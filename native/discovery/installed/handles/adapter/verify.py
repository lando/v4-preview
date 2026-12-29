"""Only inherited private fixture descriptors can supply an observation."""
from contextlib import ExitStack
import json
import os
from pathlib import Path
import select
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1]))
from composed import VERSION, bridge, compile_driver, digest, encode, prebuilt, stage
from filesystem import snapshot
from comparison import COMPLETE


def build(work, groups):
    host = stage(work, work)
    for name in ("observe.h", "observe.c", "pinned.h"):
        shutil.copy(HERE.parent / name, host)
    for name in ("session.h", "session.c", "test.c"):
        shutil.copy(HERE / name, host)
    reader = (HERE / "acquire.blood").read_text()
    assert reader.count('"lando_close"') == 1
    (host / "acquire.blood").write_text(reader.replace('"lando_close"', '"test_close"'))
    shutil.copy(HERE / "test.blood.in", host / "test.blood")
    rows = []
    for group in groups:
        row = []
        for fd, path in group:
            st = os.fstat(fd)
            row.append(f'{{{fd}, {json.dumps(str(path))}, {st.st_dev}ULL, {st.st_ino}ULL}}')
        rows.append("{" + ", ".join(row) + "}")
    (host / "fixture.h").write_text("static const LandoAnchor bindings[][4] = {" + ", ".join(rows) + "};\n")
    manifest = host / "package.blood"
    manifest.write_text(manifest.read_text().rstrip().removesuffix("}") +
        '    ffi: Ffi { symbols: ["test_offer", "lando_match", "lando_next", "test_close", "lando_document"], '
        'common: Link { c_sources: ["observe.c", "session.c", "test.c"] } }\n}\n')
    (host / "driver.blood").write_text("""namespace discovery.driver
pub fn main() -> u8 needs { std.sys.Env, std.sys.Stdio, std.sys.Fs } {
    provide { discovery.Registry, discovery.Fixture } { discovery.sample(std.os.args()) }
}
""")
    return compile_driver(work)


def exercise(work, reference, stack):
    groups = []
    fixtures = []
    for n in range(2):
        base = work / f"private {n}"
        base.mkdir(mode=0o700)
        (base / ".lando.stop").touch()
        env, app, roots = bridge._fixture(str(base))
        if n:
            app = app.rename(base / "different project")
            roots["app"] = app / ".lando"
            for tier, key in (("system", "LANDO_SYSTEM_PLUGIN_ROOT"), ("user", "LANDO_USER_DATA_ROOT")):
                roots[tier] = base / f"custom {tier}"
                env[key] = str(roots[tier])
        group = []
        for path in [*roots.values(), app]:
            path.mkdir(mode=0o700, exist_ok=True)
            fd = os.open(path, os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW)
            stack.callback(os.close, fd)
            group.append((fd, path))
        groups.append(group)
        fixtures.append((base, env, app, roots))
    binary = build(work, groups)
    for n, (base, env, app, roots) in enumerate(fixtures):
        fds = tuple(fd for fd, _ in groups[n])

        def run(status=0, expected=None, passed=fds, cwd=app, swap=False, target=app, words=COMPLETE, mutate=None, known=True):
            absent = [k for k, root in roots.items() if not (root / "plugins/registry.json").exists()]
            paths = [roots["system"], roots["user"]]
            if swap:
                paths.reverse()
            if expected is None:
                expected = b"" if status else bridge._read(reference, app, env, words)
            before = snapshot(base)
            command = [binary, str(n if mutate is None else n + len(groups)), *paths, target,
                       json.dumps(absent, separators=(",", ":")) if known else "unknown", *words]
            with subprocess.Popen(command, cwd=cwd, env={}, pass_fds=passed,
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, stdin=subprocess.PIPE) as child:
                try:
                    if mutate is not None:
                        assert select.select([child.stderr], [], [], 5)[0]
                        assert child.stderr.readline() == b"selected\n"
                        assert snapshot(base) == before
                        mutate()
                        before = snapshot(base)
                    out, err = child.communicate(b"!", timeout=5)
                    assert snapshot(base) == before
                    assert (child.returncode, out, err) == (status, expected, b""), (child.returncode, out, err, expected)
                finally:
                    if child.poll() is None:
                        child.kill()
            return expected

        run()
        zoom = (*COMPLETE[:-1], "zoom")
        if n == 0:
            (app / ".lando.yml").write_text(
                "name: demo\nservices: {web: {type: mailpit}}\ntooling: {zoomtask: {service: web, cmd: echo}}\n")
            index = base / "cache/apps" / ("tooling-" + digest(str(app))[:12]) / "commands.v1.json"
            index.parent.mkdir(parents=True)
            index.write_text(encode(prebuilt(app, base, VERSION)))
            run(words=zoom, expected=b"lando-completion 1 none\nzoomalias\nzoomtask\n")
        for tier, path in roots.items():
            bridge._observation(tier, path, f"From {tier}.")
            assert f"From {tier}.".encode() in run()
        if n == 0:
            run(words=zoom, expected=b"lando-completion 1 none\n")
            print("Prebuilt fresh cache accepted, installation invalidated cache")
        run(1, swap=True)
        run(1, known=False)
        run(1, passed=fds[:-1])
        run(1, target=fixtures[1-n][2])
        run(expected=b"lando-completion 1 none\n", cwd=fixtures[1-n][2])
        registry = roots["app"] / "plugins/registry.json"
        old = json.loads(registry.read_text())
        for summary in ("Unrelated.", "Updated."):
            bridge._observation("app", roots["app"], summary, other=True)
            registry.write_text(json.dumps(old | json.loads(registry.read_text())))
            reply = run()
            assert summary.encode() in reply and b"From app." in reply
        body = roots["app"] / "plugins/@example-other/package.json"
        saved = body.read_bytes()
        run(1, mutate=lambda: body.write_bytes(saved + b" "))
        shadow = roots["system"] / "plugins/@example-fx/package.json"
        replacement = shadow.with_suffix(".tmp")
        replacement.write_bytes(shadow.read_bytes())
        run(1, mutate=lambda: replacement.replace(shadow))
        body.write_bytes(b"{")
        run(1)
        registry.write_text("{}")
        assert b"From user." in run()
        registry.unlink()
        assert b"From user." in run()
        run(1, mutate=lambda: registry.write_text("{}"))
        run(1, mutate=lambda: (app / "late entry").touch())
        print("Private layout", n, "8 reference replies, 5 refusals, cwd isolation and 4 late changes refused")


if __name__ == "__main__":
    if not __debug__ or os.geteuid() == 0:
        raise SystemExit("Requires assertions and non-root private fixtures")
    source = Path(sys.argv[1]).resolve(strict=True)
    reference = source / "core/dist/lando"
    bridge.verify_reference(source, reference)
    with TemporaryDirectory(dir="/tmp") as temp, ExitStack() as stack:
        exercise(Path(temp), reference, stack)
