"""Linux-only, pinned private directories, no ambient installations or plugin loading."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory

from composed import HERE, bridge, compile_driver, stage


def build(work, root):
    host = stage(work, root)
    st = root.stat()
    app = (root / "synthetic app").stat()
    (host / "fixture.h").write_text(
        f'#define FIXTURE "{root}"\n#define FIXTURE_DEV {st.st_dev}ULL\n#define FIXTURE_INO {st.st_ino}ULL\n'
        f'#define APP_DEV {app.st_dev}ULL\n#define APP_INO {app.st_ino}ULL\n')
    shutil.copy(HERE / "disk/read.c", host)
    shutil.copy(HERE / "disk/reader.blood.in", host / "reader.blood")
    manifest = host / "package.blood"
    manifest.write_text(manifest.read_text().rstrip().removesuffix("}") +
                        '    ffi: Ffi { symbols: ["fixture_read"], common: Link { c_sources: ["read.c"] } }\n}\n')
    (host / "driver.blood").write_text('''namespace discovery.driver
pub fn main() -> u8 needs { std.sys.Env, std.sys.Stdio } {
    provide { discovery.Disk } { discovery.from_disk(std.os.args()) }
}
''')
    subprocess.run(["cc", "-std=c11", "-Wall", "-Wextra", "-Werror", "-fsyntax-only", "read.c"],
                   cwd=host, check=True)
    return compile_driver(work)


def snapshot(root):
    # Avoid following links or blocking on special-file refusal controls.
    def signature(p):
        st = p.lstat()
        return st.st_dev, st.st_ino, st.st_mode, st.st_size, st.st_ctime_ns, st.st_mtime_ns

    return {p: signature(p) for p in [root, *root.rglob("*")]}


def exercise(root, binary, reference, env, app, roots):
    exact = refused = 0

    def invoke(args, status, expected=b"", cwd=app):
        before = snapshot(root)
        result = subprocess.run([binary, *args], cwd=cwd, env={}, input=b"invalid stdin",
                                capture_output=True, timeout=5)
        if snapshot(root) != before or (result.returncode, result.stdout, result.stderr) != (status, expected, b""):
            raise AssertionError((args, result.returncode, result.stdout[:180], result.stderr[:180], expected[:180]))

    def compare(*words, contains=None):
        nonlocal exact
        args = ("__internal:complete", "1", "bash", str(len(words)), "lando", *words)
        expected = bridge._read(reference, app, env, args)
        if contains is not None and contains not in expected:
            raise AssertionError((words, expected))
        invoke(args, 0, expected)
        exact += 1

    def reject(cwd=app):
        nonlocal refused
        invoke(("__internal:complete", "1", "bash", "1", "lando", "fx:"), 1, cwd=cwd)
        refused += 1

    def declare(scope, summary, **claims):
        bridge._observation(scope, roots[scope], summary, claims=claims)

    compare("fx:")
    for scope in bridge.SCOPES:
        declare(scope, f"From {scope}.")
        compare("fx:", contains=f"From {scope}.".encode())
        for word in ("", "--", "--format=", "--unknown"):
            compare("fx:dump", word)
        declare(scope, None)
        compare("fx:")
    for scope in bridge.SCOPES:
        declare(scope, f"From {scope}.")
        compare("fx:", contains=f"From {scope}.".encode())
    for scope in reversed(bridge.SCOPES):
        (roots[scope] / "plugins/registry.json").unlink()
        compare("fx:")
    declare("app", "Run fx:dump.", topLevelAlias=True, aliases=["fxtest", "fx:export"])
    for words in [("fx",), ("dum",), ("fx:",), ("fxtest", "--"), ("fx:export", "--format=")]:
        compare(*words)
    declare("app", "Run fx:dump.", aliases=["plugin:missing", "meta", "help", "start", "db:reset"])
    for word in ("plugin:mis", "meta", "help", "start", "db:reset"):
        compare(word)
    declare("app", "Run fx:dump.", aliases=["fxtest", "fx:other"])
    bridge._observation("user", roots["user"], "Other owner.", other=True, claims={"aliases": ["fxtest"]})
    compare("fxte", contains=b"Other owner.")
    compare("fx:other", contains=b"Other owner.")
    declare("user", None)
    compare("fxte", contains=b"Run fx:dump.")
    declare("app", "Run fx:dump.", hidden=True, aliases=["fxtest"])
    for words in [("fx:",), ("fxte",), ("fx:dump", "--"), ("fxtest", "--")]:
        compare(*words)

    # No further reference launches. Every malformed observation stays native-only.
    declare("app", "Run fx:dump.")
    plugins = roots["app"] / "plugins"
    registry = plugins / "registry.json"
    package = plugins / "@example-fx/package.json"
    raw, body = registry.read_bytes(), package.read_bytes()
    hit = b"lando-completion 1 none\nfx:dump\tRun fx:dump.\n"
    args = ("__internal:complete", "1", "bash", "1", "lando", "fx:")
    # A FIFO in place of index.ts would block an implementation that read the module.
    os.mkfifo(package.with_name("index.ts"))
    invoke(args, 0, hit)
    invoke(("fx:dump",), 2)
    invoke(("help", "fx:dump"), 2)
    reject(root)
    for path, data, limit in [(registry, raw, 32768), (package, body, 16384)]:
        path.write_bytes(data.ljust(limit))
        invoke(args, 0, hit)
        for bad in [b"", b"\xff", data[:-1], data + b"{}", data.ljust(limit + 1),
                    data[:-1] + b"," + data[1:], data.replace(b'"name":', b'"name":"bad","name":')]:
            path.write_bytes(bad)
            reject()
        path.unlink()
        os.mkfifo(path)
        reject()
        path.unlink()
        path.mkdir()
        reject()
        path.rmdir()
        path.write_bytes(data)
        link = path.with_name("duplicate")
        os.link(path, link)
        reject()
        link.unlink()
    for path in [registry, package, package.parent, plugins, roots["app"], roots["system"], roots["user"]]:
        saved = path.with_name(path.name + ".saved")
        path.rename(saved)
        path.symlink_to(saved)
        reject()
        path.unlink()
        path.symlink_to("missing")
        reject()
        path.unlink()
        saved.rename(path)
    package.unlink()
    reject()
    package.write_bytes(body)
    for bad in [raw.replace(b"/@example-fx", part) for part in (
            b"/../plugins/@example-fx", b"//@example-fx", b"/other", b"/@example-fx/.")]:
        registry.write_bytes(bad)
        reject()
    registry.write_bytes(raw)
    # Two different names flatten to the same canonical directory.
    def register(rows, name, size=0):
        folder = plugins / name.replace("/", "-")
        folder.mkdir(exist_ok=True)
        rows[name] = dict(name=name, version="1.0.0", path=str(folder))
        contents = body.replace(b"@example/fx", name.encode())
        (folder / "package.json").write_bytes(contents.ljust(size))

    rows = {}
    register(rows, "@example-fx/one")
    register(rows, "@example/fx-one")
    registry.write_text(json.dumps(rows))
    reject()
    for count, size in [(33, 0), (16, 16384)]:
        rows = {}
        for i in range(count):
            register(rows, f"@example/fx{i}", size)
        registry.write_text(json.dumps(rows))
        reject()
    registry.write_bytes(raw)
    for scope in ("system", "user"):
        path = roots[scope] / "plugins/registry.json"
        path.write_bytes(b"{")
        reject()
        path.unlink()
    invoke(args, 0, hit)
    root.chmod(0o755)
    reject()
    root.chmod(0o700)
    old_app = root / "old app"
    app.rename(old_app)
    app.mkdir()
    reject()
    app.rmdir()
    old_app.rename(app)
    saved = root.with_name("old")
    root.rename(saved)
    root.mkdir(mode=0o700)
    (saved / "synthetic app").rename(app)
    reject()
    if (exact, refused) != (42, 48):
        raise AssertionError((exact, refused))
    print(exact, "byte-exact filesystem comparisons,", refused, "observation refusals and 2 routing refusals")


if __name__ == "__main__":
    source = Path(sys.argv[1]).resolve(strict=True)
    reference = source / "core/dist/lando"
    bridge.verify_reference(source, reference)
    with TemporaryDirectory(dir="/tmp") as tmp:
        work = Path(tmp)
        root = work / "fixture"
        root.mkdir(mode=0o700)
        (root / ".lando.stop").touch()
        env, app, roots = bridge._fixture(str(root))
        binary = build(work, root)
        exercise(root, binary, reference, env, app, roots)
