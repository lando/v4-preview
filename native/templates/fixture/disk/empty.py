"""Only the pinned reference may publish, in private synthetic directories."""
from hashlib import sha256
import json
import os
import stat
import sys
from uuid import UUID


def require(value, reason):
    if not value:
        raise RuntimeError(reason)


def wire(value):
    return json.dumps(value, separators=(",", ":")).encode()


def observe(work):
    from readonly import identity, inventory, opened

    files = {}
    with opened(None, work, True) as root:
        anchor = identity(os.fstat(root))
        require(stat.S_IMODE(os.fstat(root).st_mode) == 0o700, "private root")
        for name in inventory(root, {".lando.yml", "keep.txt"}):
            with opened(root, name) as fd:
                info = os.fstat(fd)
                require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= 1024, "file")
                data = os.read(fd, 1025)
                require(len(data) == info.st_size, "size changed")
                files[name] = (identity(info), stat.S_IMODE(info.st_mode), data)
    return anchor, files


def exercise(fixture, work, ids):
    args = ["init", ".", "--recipe=empty", "--name=shop", "--yes", "--format=json"]
    anchor, before = observe(work)
    occupied = ".lando.yml" in before
    view = dict(anchor=anchor[1], generation=anchor[-1], pending=False, yaml=occupied, ts=False)
    if not before:
        for argv, data in ((args[:-1], wire(view)), (args, wire(dict(view, pending=True))),
                           (args, wire(dict(view, anchor=0))), (args, wire(view) + b" ")):
            rejected = fixture.run("/suite/prepare", work, argv, data)
            require((rejected.returncode, rejected.stdout, rejected.stderr) == (2, b"", b""), "probe refusal")
        ts = fixture.run("/suite/prepare", work, args, wire(dict(view, ts=True)))
        require(ts.returncode == 1 and not ts.stderr and json.loads(ts.stdout)["conflict"] == ".lando.ts",
                "alternate Landofile")
    probe = fixture.run("/suite/prepare", work, args, wire(view))
    require(probe.returncode == int(occupied) and not probe.stderr, "projection status")
    candidate = json.loads(probe.stdout)
    require(candidate["fixtureOnly"] is True and candidate["applyEnabled"] is False, "projection scope")
    require(observe(work) == (anchor, before), "projection touched project")
    result = fixture.run("/suite/reference", work, args)
    after, files = observe(work)
    require(after[:2] == anchor[:2] and all(files[p] == item for p, item in before.items()), "preservation")
    require(set(files) == set(before) | {".lando.yml"}, "unexpected outputs")
    envelope = dict(apiVersion="v4", command="apps:init", ok=not occupied)
    if occupied:
        require(after == anchor and candidate["conflict"] == ".lando.yml", "conflict changed root")
        path = str(work / candidate["conflict"])
        envelope["error"] = dict(_tag="InitTargetExistsError", message="Init target already has a Landofile: " + path,
                                 remediation="Remove the existing Landofile or choose a different directory.", path=path)
    else:
        plan = candidate["preview"]
        _, mode, data = files[".lando.yml"]
        digest = sha256(data).hexdigest()
        require(mode == 0o644 and len(data) == 384 and data == plan["landofile"].encode(), "bytes or mode")
        require(plan["outputs"] == [dict(destination=".lando.yml", mode=mode, digest="sha256:" + digest,
                                         bytes=len(data))], "plan receipt")
        # Only the runtime transaction ID is variable. Validate it before
        # constructing the expected reference envelope from the staged plan.
        uid = json.loads(result.stdout)["result"]["receipt"]["id"]
        require(str(UUID(uid)) == uid and UUID(uid).version == 4 and uid not in ids, "transaction ID")
        ids.add(uid)
        receipt = dict(id=uid, written=[".lando.yml"], removed=[], backups=[],
                       created=[dict(path=".lando.yml", digest=digest, mode=mode)])
        envelope["result"] = dict(appName="shop", directory=str(work), answers=dict(name="shop"),
                                  messages=plan["messages"], skippedScaffold=[], preview=plan, receipt=receipt)
    envelope.update(warnings=[], deprecations=[])
    require((result.returncode, result.stdout, result.stderr) == (int(occupied), wire(envelope) + b"\n", b""),
            "reference envelope mismatch")
    return int(occupied)


def main():
    require(os.getpid() == 1 and os.getcwd() == "/suite", "private supervisor required")
    sys.path.insert(0, "/suite")
    from cases import preflight
    preflight()
    from reference_fixture import Fixture, POLICY
    require(POLICY == {"PATH": "/usr/bin:/bin", "LANDO_PROVIDER": "disabled",
                       "LANDO_CONFIG__TELEMETRY__ENABLED": "false"}, "child policy")
    ids = set()
    conflicts = 0
    for case in ("empty", "keep", "occupied"):
        fixture = Fixture()
        with fixture:
            work = fixture.root / "app"
            work.mkdir(mode=0o700)
            if case != "empty":
                (work / "keep.txt").write_bytes(b"preserve\n")
            if case == "occupied":
                (work / ".lando.yml").write_bytes(b"name: another\n")
            conflicts += exercise(fixture, work, ids)
            if case == "empty":
                conflicts += exercise(fixture, work, ids)
    require(len(ids) == conflicts == 2 and not os.listdir("/tmp"), "incomplete fixtures")
    print(json.dumps(dict(initialized=len(ids), conflicts=conflicts)))


if __name__ == "__main__":
    main()
