"""Use the public installed cases unchanged. Only the completion steps are implemented."""
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent


def launch(work, args):
    # The acceptance driver owns these three exact fixture paths. Never
    # follow registry-controlled paths or import the fixture's index.ts.
    fixture = work / "fixture"
    app = fixture / "synthetic app"
    home = work / "input"
    layers = dict(home=str(home), app_root=str(app), version="4.0.0-dev+48d4e9187")
    for tier, root in [("system", fixture / "home/plugins/plugins"),
                       ("user", fixture / "home/data/plugins"), ("app", app / ".lando/plugins")]:
        layers[tier] = []
        registry = root / "registry.json"
        if not registry.exists():
            continue
        entries = json.loads(registry.read_bytes())
        for entry in entries.values():
            package = root / "@example-fx"
            if entry["path"] != str(package) or package.resolve() != package:
                raise ValueError("Unexpected synthetic fixture package")
            layers[tier].append(json.dumps(json.loads((package / "package.json").read_bytes())["landoPlugin"]))
    (home / "layers.json").write_text(json.dumps(layers))
    exe = str(work / "adapter")
    os.execve(exe, [exe, *args], {"HOME": str(home)})


def compare_all(work, source, reference):
    sys.path.insert(0, str(source / "native/acceptance"))
    from gate import compare, execute
    from next_cases import next_cases

    home = work / "input"
    home.mkdir()
    (work / "driver.blood").write_text(f'''namespace discovery.driver
pub fn main() -> u8 needs {{ std.sys.Env, std.sys.Stdio, std.sys.Fs }} {{
    discovery.synthetic(std.os.args(), "4.0.0-dev+48d4e9187", "{home}")
}}
''')
    subprocess.run([HERE.parent / "workspace.sh", "installed", work], check=True)
    subprocess.run(["cc", "-O2", source / "native/acceptance/measure.c", "-o", work / "measure"], check=True)
    launcher = work / "fixture-entry"
    launcher.write_text(f'''#!{sys.executable}
import runpy
import sys
from pathlib import Path
runpy.run_path({str(Path(__file__).resolve())!r})["launch"](Path(__file__).parent, sys.argv[1:])
''')
    launcher.chmod(0o700)
    cases = [c for c in next_cases({"recipes": [], "templates": []}, source) if c.plugin]
    assert len(cases) == 16
    hits = gaps = 0
    for case in cases:
        pair = {"reference": execute(case, reference, work, "reference"),
                "candidate": execute(case, launcher, work)}
        report = compare(case, pair, work)
        expected = [i for i in range(len(case.steps)) if i not in case.replies]
        assert report["status"] == ("mismatch" if expected else "pass"), (case.name, report["status"])
        assert [i for i, fields in report["changed"]] == expected, (case.name, report["changed"])
        for i, step in enumerate(pair["candidate"][0]):
            if i in case.replies:
                assert step["stdout"] == case.replies[i] and step["read_only"]
                hits += 1
            else:
                assert (step["code"], step["stdout"], step["stderr"]) == (2, b"", b"")
                gaps += 1
        print(case.name, report["status"])
    print(hits, "exact completion steps,", gaps, "unsupported help steps")


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Enable Python assertions")
    with TemporaryDirectory(dir="/tmp", prefix="lando-accept-") as tmp:
        source = Path(sys.argv[2]).resolve() if len(sys.argv) > 2 else HERE.parents[2]
        compare_all(Path(tmp), source, Path(sys.argv[1]).resolve(strict=True))
