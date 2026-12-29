"""Run only the seven cache cases against synthetic roots and two compiled binaries."""
import json
import shlex
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / "acceptance"))
from cases import slice_cases
from gate import compare, environment, execute, snapshot


def build(work, *, paired=False):
    # Embed roots only from our fresh private directory under /tmp.
    fixture = work / "fixture"
    fixture.mkdir()
    env = environment(fixture)
    # These gate settings affect telemetry and shell setup. The native
    # adapter supports neither and refuses unknown installation overrides.
    del env["LANDO_CONFIG__TELEMETRY__ENABLED"], env["LANDO_SHELL_PROFILE"]
    (work / "driver.blood").write_text(f'''namespace discovery.driver
pub fn main() -> u8 needs {{ std.sys.Env, std.sys.Fs, std.sys.Stdio }} {{
    let host = discovery.Installation {{ environment_names: {json.dumps(sorted(env))},
        system_plugin_root: "{fixture}/home/plugins", complete: true }}
    discovery.{"paired" if paired else "workflow"}(std.os.args(), "{fixture}", host)
}}
''')
    subprocess.run([HERE.parent / "workspace.sh", "workflow", work], check=True)
    subprocess.run(["cc", "-std=c11", "-Wall", "-Wextra", "-Werror", "-pedantic",
                    HERE / "windows_names_test.c", "-o", work / "names-test"], check=True)
    subprocess.run([work / "names-test"], env={}, check=True)
    subprocess.run(["cc", "-O2", HERE.parents[1] / "acceptance/measure.c", "-o", work / "measure"], check=True)

    # Keep the process name inventory identical to the compiled observation.
    launcher = work / "native"
    launcher.write_text(f"""#!/bin/sh
exec /usr/bin/env -i {shlex.join([k + "=" + v for k, v in env.items()])} "{work}/adapter" "$@"
""")
    launcher.chmod(0o700)
    return launcher


def compare_workflows(work, native, reference):
    cases = [c for c in slice_cases({"templates": []}) if c.name.startswith("cache/")]
    assert len(cases) == 7
    for case in cases:
        pair = {"reference": execute(case, reference, work, "reference"),
                "candidate": execute(case, native, work)}
        report = compare(case, pair, work)
        # The published filename changed. Never claim an LCAC record exists.
        expected = [[i, ["stdout"]] for i in case.index_tasks]
        assert report["status"] == "mismatch", (case.name, report["status"])
        assert report["changed"] == expected, (case.name, report["changed"])
        assert not any((work / "fixture/home/cache/apps").rglob("commands.bin"))
        for i in case.index_tasks:
            out = pair["candidate"][0][i]["stdout"]
            original = pair["reference"][0][i]["stdout"]
            path = Path(json.loads(out)["result"]["appCommandCachePath"])
            assert path.parent.parent == work / "fixture/home/cache/apps"
            assert path.name == "commands.v1.json" and path.is_file()
            assert original.count(b'/commands.bin"') == 1
            assert out == original.replace(b'/commands.bin"', b'/commands.v1.json"'), (out, original)
        print(case.name, "exact completions:", len(case.steps) - len(expected), "filename changes:", len(expected))


def negative_controls(work, native):
    fixture = work / "fixture"
    app = fixture / "synthetic app"
    source = app / ".lando.yml"
    original = source.read_bytes()
    cases = [
        b"services: {web: {type: redis:7}}",  # metadata only, no artifact projection
        b"services: {db: {type: postgres, image: custom}}",
        b"services: {a: {type: postgres}, b: {type: postgres}}",
        b"services: {db: {type: postgres}}\ntooling: {psql: {service: db, cmd: fake}}",
        b"tooling: {hello: {disabled: true}}",
        b"recipe: toolbox",
        b"includes: []",
    ]
    for body in cases:
        source.write_bytes(b"name: demo\n" + body + b"\n")
        before = snapshot(fixture)
        r = subprocess.run([native, "app:cache:refresh", "--format=json"], cwd=app, env={}, capture_output=True, timeout=10)
        assert (r.returncode, r.stdout, r.stderr) == (1, b"", b"")
        assert before == snapshot(fixture)
    source.write_bytes(original)
    print(len(cases), "native-only refusal controls preserved the cache")


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Workflow checks require Python assertions")
    with TemporaryDirectory(prefix="lando-workflow-", dir="/tmp") as tmp:
        work = Path(tmp)
        native = build(work)
        compare_workflows(work, native, Path(sys.argv[1]).resolve(strict=True))
        negative_controls(work, native)
