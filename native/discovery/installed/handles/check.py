"""Exercise the handle reader without a shipped route or installed modules."""
from contextlib import ExitStack
from hashlib import sha256
import os
from pathlib import Path
import select
import shlex
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
from composed import bridge, compile_driver, stage
from filesystem import snapshot
sys.path.insert(0, str(HERE.parents[2] / "acceptance"))
from next_cases import next_cases


def build(work, root, anchors):
    host = stage(work, root)
    for name in ("observe.h", "observe.c", "pinned.h", "fixture.c"):
        shutil.copy(HERE / name, host)
    lines = []
    for fd, path in anchors:
        st = os.fstat(fd)
        lines.append(f'{{{fd}, "{path}", {st.st_dev}ULL, {st.st_ino}ULL}}')
    (host / "fixture.h").write_text("static const LandoAnchor anchors[] = {" + ", ".join(lines) + "};\n")
    manifest = host / "package.blood"
    manifest.write_text(manifest.read_text().rstrip().removesuffix("}") +
                        '    ffi: Ffi { symbols: ["fixture_read", "fixture_finish"], '
                        'common: Link { c_sources: ["observe.c", "fixture.c"] } }\n}\n')
    # Keep the existing SDK owner's reader input byte-stable. Only the
    # scratch copy adds a terminal operation to each of the two scans.
    raw = (HERE.parent / "disk/reader.blood.in").read_bytes()
    if sha256(raw).hexdigest() != "6e5d99b0550798b47435fe9347126e29c0ca13bdbcbc65afbe7b6f7226aa0069":
        raise ValueError("Review the acquisition bridge before staging")
    reader = raw.decode().replace("pub extern service Disk {", '''pub extern service Disk {
    fn finish(parsed: u64) -> u64 = "fixture_finish"''')
    reader = reader.replace("priv fn acquire()", """priv fn acquire() -> Option<Observations> needs { Disk } {
    let candidate = read_documents()
    if Disk.finish(if candidate.is_some() { 1 } else { 0 }) != 1 { return .None }
    candidate
}

priv fn read_documents()""")
    (host / "reader.blood").write_text(reader)
    (host / "driver.blood").write_text('''namespace discovery.driver
pub fn main() -> u8 needs { std.sys.Env, std.sys.Stdio } {
    provide { discovery.Disk } { discovery.from_disk(std.os.args()) }
}
''')
    return compile_driver(work)


def exercise(work, source, reference, stack):
    root = work / "private roots"
    root.mkdir(mode=0o700)
    (root / ".lando.stop").touch()
    env, app, roots = bridge._fixture(str(root))
    anchors = []
    for tier in bridge.SCOPES:
        path = roots[tier]
        path.mkdir(mode=0o700)
        fd = os.open(path, os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW)
        stack.callback(os.close, fd)
        anchors.append((fd, path))
    binary = build(work, root, anchors)
    fds = tuple(fd for fd, _ in anchors)

    def invoke(args, expected, status=0, passed=fds):
        before = snapshot(root)
        r = subprocess.run([binary, *args], pass_fds=passed, cwd=app, env={},
                           capture_output=True, input=b"", timeout=5)
        assert before == snapshot(root)
        assert (r.returncode, r.stdout, r.stderr) == (status, expected, b""), r

    cases = [c for c in next_cases(dict(recipes=[], templates=[]), source)
             if c.name.startswith("installed/") and c.name.endswith(("/complete", "/unregister"))]
    total = 0
    for case in cases:
        # Match the registry and descriptor of install_plugin, omitting its
        # executable module. Unregistered files remain deliberately present.
        plugins = roots[case.plugin] / "plugins"
        bridge._observation(case.plugin, roots[case.plugin], "Run fx:dump.")
        for i, expected in case.replies.items():
            if i in case.edits:
                path, data = case.edits[i]
                assert app / path == plugins / "registry.json"
                (app / path).write_bytes(data)
            args = shlex.split(case.steps[i][0])
            assert args[0] == "__internal:complete"
            oracle = bridge._read(reference, app, env, args)
            assert oracle == expected
            invoke(args, oracle)
            total += 1
        (plugins / "registry.json").unlink()
    assert len(cases) == 4 and total == 5
    invoke(args, b"", 1, fds[:-1])
    invoke(["fx:dump"], b"", 2)
    invoke(["help", "fx:dump"], b"", 2)
    bridge._observation("app", roots["app"], "Run fx:dump.")
    package = roots["app"] / "plugins/@example-fx/package.json"
    original = package.read_bytes()
    package.unlink()
    invoke(args, b"", 1)
    package.write_bytes(original)
    registry = package.parent.parent / "registry.json"
    for path, limit in ((package, 16384), (registry, 32768)):
        content = path.read_bytes()
        for bad in (content.ljust(limit + 1), content[:-1], b"\xff"):
            path.write_bytes(bad)
            invoke(args, b"", 1)
        path.write_bytes(content)
        saved = path.with_suffix(".saved")
        path.rename(saved)
        path.symlink_to(saved)
        invoke(args, b"", 1)
        path.unlink()
        os.link(saved, path)
        invoke(args, b"", 1)
        path.unlink()
        saved.rename(path)
    raw = registry.read_bytes()
    registry.write_bytes(raw.replace(b"/@example-fx", b"/../plugins/@example-fx"))
    invoke(args, b"", 1)
    registry.write_bytes(raw)
    invoke(args, b"lando-completion 1 none\nfx:dump\tRun fx:dump.\n")
    print("3 exact installed completion probes, 2 exact unregister completion steps, 15 refusals")

    # Reuse the same reader with different parent paths, independent of the
    # SDK fixture layout. The probe only reads. Mutations happen here.
    base = work / "handles"
    base.mkdir()
    paths = [base / tier for tier in ("vendor", "local", "project")]
    for path in paths:
        path.mkdir()
    bridge._observation("app", paths[2], "Run fx:dump.")
    for mode in ("unsupported", "linux"):
        probe = work / mode
        flags = [] if mode == "linux" else ["-DLANDO_NO_HANDLES"]
        subprocess.run(["cc", "-std=c11", "-Wall", "-Wextra", "-Werror", *flags,
                        HERE / "observe.c", HERE / "controls.c", "-o", probe], check=True)
        for scenario in (["unsupported"] if flags else ["escape", "short"]):
            subprocess.run([probe, scenario, *paths], cwd=app, env={}, check=True, timeout=5)

    def barrier(scenario, mutate):
        with subprocess.Popen([work / "linux", scenario, *paths], env={}, cwd=app,
                              stdout=subprocess.PIPE, stdin=subprocess.PIPE) as child:
            try:
                assert select.select([child.stdout], [], [], 5)[0]
                assert child.stdout.readline() == b"observed\n"
                mutate()
                child.communicate(b"!", timeout=5)
                assert child.returncode == 0, scenario
            finally:
                if child.poll() is None:
                    child.kill()

    barrier("stable", lambda: None)
    plugins = paths[2] / "plugins"
    for leaf in [plugins / "registry.json", plugins / "@example-fx/package.json"]:
        tmp = leaf.with_suffix(".replacement")
        tmp.write_bytes(leaf.read_bytes())
        barrier("between scans", lambda: tmp.replace(leaf))
        old = leaf.read_bytes()
        barrier("edit", lambda: leaf.write_bytes(old + b" "))
    missing = paths[0] / "plugins"
    barrier("absent appears", lambda: missing.mkdir())
    moved = base / "old"

    def replace_anchor():
        paths[1].rename(moved)
        paths[1].mkdir()

    barrier("root replaced", replace_anchor)
    print("Stable scan accepted, 6 synchronized changes refused, invalid bindings and bounds refused")


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Checks require assertions")
    source = Path(sys.argv[1]).resolve(strict=True)
    reference = source / "core/dist/lando"
    bridge.verify_reference(source, reference)
    with TemporaryDirectory(dir="/tmp") as directory, ExitStack() as stack:
        exercise(Path(directory), source, reference, stack)
