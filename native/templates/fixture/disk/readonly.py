"""Fixed private dry runs only. No create/apply command is sent to the reference."""
from contextlib import contextmanager
from hashlib import sha256
import json
import os
import stat
import sys


def require(ok, reason):
    if not ok:
        raise RuntimeError(reason)


@contextmanager
def opened(parent, leaf, directory=False):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    fd = os.open(leaf, flags | (os.O_DIRECTORY if directory else 0), dir_fd=parent)
    try:
        before = os.fstat(fd)
        require(before.st_uid == os.geteuid(), "unexpected owner")
        yield fd
        after = os.stat(leaf, dir_fd=parent, follow_symlinks=False)
        require(identity(before) == identity(after), "entry changed")
    finally:
        os.close(fd)


def identity(info):
    return (info.st_dev, info.st_ino, info.st_uid, info.st_mode, info.st_nlink,
            info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def inventory(fd, allowed):
    names = set()
    with os.scandir(fd) as entries:
        for item in entries:
            require(item.name in allowed and item.name not in names, "unexpected entry")
            names.add(item.name)
    return names


def read(parent, leaf, path, mode, ids):
    with opened(parent, leaf) as fd:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= 1024
                and stat.S_IMODE(info.st_mode) == mode, "unsafe file")
        data = os.read(fd, 1025)
        require(len(data) == info.st_size, "file changed")
        ids[path] = identity(info)
        return dict(path=path, kind="file", mode=f"{mode:04o}", digest=sha256(data).hexdigest(),
                    content=data.decode("ascii"))


def acquire(base, name):
    require(name in ("redis", "mailpit") and str(base.parent) == "/tmp"
            and base.name.startswith("lando-template-"), "invalid acquisition root")
    ids = {}
    with opened(None, base, True) as anchor, opened(anchor, "shop", True) as root:
        require(stat.S_IMODE(os.fstat(anchor).st_mode) == 0o700, "private parent")
        require(stat.S_IMODE(os.fstat(root).st_mode) == 0o700, "private root")
        ids["."] = identity(os.fstat(root))
        names = inventory(root, {".lando.yml", ".lando"})
        files = [read(root, ".lando.yml", ".lando.yml", 0o600, ids)]
        if ".lando" in names:
            with opened(root, ".lando", True) as sub:
                ids[".lando"] = identity(os.fstat(sub))
                leaf = name + ".yml"
                require(stat.S_IMODE(os.fstat(sub).st_mode) == 0o700 and inventory(sub, {leaf}) == {leaf},
                        "unexpected fragment directory")
                files.append(read(sub, leaf, ".lando/" + leaf, 0o644, ids))
    return dict(root=str(base / "shop"), files=files), ids


def unsafe_cases(Fixture):
    rejected = 0
    for fault in ("missing", "mode", "link", "directory-link", "fifo", "hardlink", "layer", "oversize"):
        fixture = Fixture()
        with fixture:
            work = fixture.root / "shop"
            work.mkdir(mode=0o700)
            root = work / ".lando.yml"
            if fault == "link":
                root.symlink_to("missing")
            elif fault == "fifo":
                os.mkfifo(root, 0o600)
            elif fault != "missing":
                root.write_bytes(b"x" * (1025 if fault == "oversize" else 1))
                root.chmod(0o644 if fault == "mode" else 0o600)
                if fault == "directory-link":
                    (work / ".lando").symlink_to(".")
                if fault == "hardlink":
                    os.link(root, fixture.root / "other")
                if fault == "layer":
                    (work / ".lando.local.yml").touch()
            try:
                acquire(fixture.root, "redis")
            except (RuntimeError, OSError):
                rejected += 1
            else:
                raise RuntimeError(("unsafe acquisition", fault))
    return rejected


def wire(view):
    return json.dumps(view, separators=(",", ":")).encode()


def compare(fixture, name, mask, web, fragment):
    work = fixture.root / "shop"
    work.mkdir(mode=0o700)
    path = f".lando/{name}.yml"
    (work / ".lando.yml").write_bytes(web + (f"includes:\n  - {path}\n".encode() if mask & 2 else b""))
    (work / ".lando.yml").chmod(0o600)
    if mask & 1:
        (work / ".lando").mkdir(mode=0o700)
        (work / path).write_bytes(fragment)
    before = acquire(fixture.root, name)
    args = ["create", name, "--add", "--no-interactive", "--format=json", "--dry-run"]
    reference = fixture.run("/suite/reference", work, args)
    require(acquire(fixture.root, name) == before, "reference changed project")
    require(reference.returncode == 0 and not reference.stderr, "reference failure")
    plan = json.loads(reference.stdout)["result"]
    require(plan["status"] == "planned" and plan["template"]["id"] == name
            and plan["source"] == {"kind": "bundled"} and plan["mode"] == "add"
            and plan["approval"] == dict(requirement="exempt", trustReasons=[], items=[])
            and all(step["kind"] in ("lando", "message") for step in plan["steps"]), "unexpected plan")
    view = before[0]
    native = fixture.run("/suite/preview", work, args, wire(view))
    require((native.returncode, native.stdout, native.stderr) == (0, reference.stdout, b""),
            ("wire mismatch", name, mask, native.returncode))
    refused = 0
    if not mask:
        cases = [(args[:-1], wire(view)), (args + ["--yes"], wire(view)),
                 (args, wire(dict(view, root="/tmp/../shop"))), (args, wire(dict(view, files=[]))),
                 (args, wire(dict(view, files=[dict(view["files"][0], digest="0"*64)]))),
                 (args, b"\xff"), (args, b" " * 8193)]
        for argv, data in cases:
            result = fixture.run("/suite/preview", work, argv, data)
            require((result.returncode, result.stdout, result.stderr) == (2, b"", b"NativeUnsupportedError\n"),
                    "expected refusal")
            refused += 1
        row = plan["files"][0]
        fragment = ("\n".join(row["added"]) + "\n").encode()
        require(row["path"] == path and len(fragment) <= 1024 and sha256(fragment).hexdigest() == row["digest"],
                "fragment seed")
    require(acquire(fixture.root, name) == before, "native changed project")
    return fragment, refused


def reordered(fixture, name, text):
    from cases import invoke, same

    work = fixture.root / "shop"
    work.mkdir(mode=0o700)
    root = work / ".lando.yml"
    root.write_bytes(text.encode())
    root.chmod(0o600)
    view, ids = acquire(fixture.root, name)
    args = ["create", name, "--add", "--no-interactive", "--format=json", "--dry-run"]
    plan = invoke(fixture, work, args)["result"]
    require(acquire(fixture.root, name) == (view, ids), "reference mutation")
    for key in ("project", "destination"):
        require(plan[key] == str(work), "reference destination")
        plan[key] = work.name
    request = dict(template=name, project=work.name, instance=name, service="", files=view["files"])
    proc = fixture.run("/suite/planner", work, [], wire(request))
    require(proc.returncode == 0 and not proc.stderr, "planner failed")
    actual = json.loads(proc.stdout)
    require(actual["ok"] is True and actual["applyEnabled"] is False and same(actual["result"], plan),
            ("reordered plan mismatch", name, text))
    for write, row in zip(actual["writes"], plan["files"], strict=True):
        data = write["content"].encode()
        require(write["path"] == row["path"] and sha256(data).hexdigest() == row["digest"]
                and len(data) == row["byteLength"], "proposed bytes")
    require(acquire(fixture.root, name) == (view, ids), "planner mutation")


def main():
    if os.getpid() != 1 or os.getcwd() != "/suite":
        raise RuntimeError("private supervisor required")
    sys.path.insert(0, "/suite")
    from cases import preflight
    preflight()
    from reference_fixture import Fixture, POLICY
    require(POLICY == {"PATH": "/usr/bin:/bin", "LANDO_PROVIDER": "disabled",
                       "LANDO_CONFIG__TELEMETRY__ENABLED": "false"}, "child policy")
    web = sys.stdin.buffer.read(1024)
    require(web == b"name: shop\nservices:\n  web:\n    type: node:22\n", "fixture")
    unsafe = unsafe_cases(Fixture)
    matched = refused = layouts = 0
    for name in ("redis", "mailpit"):
        fragment = None
        for mask in range(4):
            fixture = Fixture()
            with fixture:
                fragment, count = compare(fixture, name, mask, web, fragment)
                matched += 1
                refused += count
        for text in (
            'lando: "^4"\nname: shop\n',
            "services:\n  api:\n    type: node:22\nname: store\n",
            'primary: jobs\nlando: "^4"\n' + web.decode() + "  jobs:\n    type: php:8.4\n",
            web.decode() + '  inbox:\n    type: mailpit\nprimary: web\nlando: "^4"\n',
            'services:\n  web:\n    type: node:22\nprimary: web\nname: shop\nlando: "^4"\n',
            'lando: "^4"\nservices:\n  api:\n    environment:\n      LOG_LEVEL: debug\n'
            '    type: node:22\n  web:\n    type: php:8.4\nname: store\nprimary: api\n',
        ):
            fixture = Fixture()
            with fixture:
                reordered(fixture, name, text)
                layouts += 1
    require(not os.listdir("/tmp"), "leftover fixture")
    print(json.dumps(dict(matched=matched, layouts=layouts, refused=refused, unsafe=unsafe)))


if __name__ == "__main__":
    main()
