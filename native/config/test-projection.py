"""Check pure config APIs through a disposable, stdio-only adapter."""
import argparse
from dataclasses import replace
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "acceptance"))
from controls import reference_ok
from gate import execute
from next_cases import SELECTORS, next_cases


def build(work):
    (work / "workspace.blood").write_text(
        'Workspace { toolchain: "0.0.26", members: ["config", "configprobe"] }')
    shutil.copy(HERE / "package.lock", work)
    package = work / "config"
    package.mkdir()
    for source in HERE.glob("*.blood"):
        shutil.copy(source, package)
    manifest = package / "package.blood"
    pin = '    toolchain: "0.0.26"\n'
    assert pin in manifest.read_text()
    manifest.write_text(manifest.read_text().replace(pin, ""))
    probe = work / "configprobe"
    probe.mkdir()
    (probe / "package.blood").write_text(
        'Package { name: "configprobe", entry: "configprobe.main", caps: [.Stdio], '
        'deps: [Dep { name: "config", caps: [] }] }')
    shutil.copy(HERE / "consumer/projection.blood.in", probe / "main.blood")
    binary = work / "probe"
    subprocess.run(["blood", "--frozen", "build", "configprobe.main", "--release", "-o", binary],
                   cwd=work, check=True)
    return binary


def run(binary, content, file=".lando.yml", selector="", expected="", merged=False):
    payload = dict(content=content, file=file, selector=selector, expected=expected, merged=merged)
    result = subprocess.run([binary], env={}, cwd=binary.parent, check=True, capture_output=True,
                            input=json.dumps(payload).encode(), timeout=5)
    assert not result.stderr and b"synthetic_private" not in result.stdout
    return result.stdout.decode()


def negative_controls(binary):
    schedule = "services:\n  app:\n    schedule: [{name: demo, every: '99 * * * *', run: test}]"
    private = "synthetic_private"
    git = "services:\n  app:\n    build: {artifact: {run: test, sources: [{git: '%s', path: /srv}]}}"
    for content, status in [
        (schedule.replace("demo", private), "suppressed"),
        (schedule.replace("app", private), "suppressed"),
        (schedule.replace("99", private), "{"),
        (git % f"https://{private}@example.test/repo", "suppressed"),
        (git % f"../{private}", "{"),
        (f"lando: 'bad {private}'", "range:"),
        (f"name: demo\n{private}: 1\n{private}: 2", "unknown"),
        (f"{private}: 1\nlando: '1.x.2'", "unknown"),
        (f"{private}: 1\n" + schedule, "suppressed"),
        ("".join(f"unknown{i}: 1\n" for i in range(65)) + schedule, "unknown"),
    ]:
        assert run(binary, content).startswith(status), status
    print("10 suppression and disclosure controls passed")


def cases():
    for case in next_cases({"recipes": [], "templates": []}, HERE.parents[1]):
        if case.name.startswith(("selector/", "strict/")):
            yield case
        if case.name == "strict/cron/invalid":
            for name, expression in [("step", "@every 7m"), ("control", "0 0 * *\n*")]:
                yaml = case.files[".lando.yml"].replace(b"'99 * * * *'", json.dumps(expression).encode())
                yield replace(case, name="strict/cron/" + name, files={".lando.yml": yaml})


def compare(work, binary, reference):
    negative_controls(binary)
    subprocess.run(["cc", "-O2", HERE.parent / "acceptance/measure.c", "-o", work / "measure"], check=True)
    counts = {"validated": 0, "rejected": 0, "range": 0, "selector": 0}
    for case in cases():
        steps, error = execute(case, reference, work, "reference")
        assert not error and len(steps) == 1 and reference_ok(case, 0, steps[0]), case.name
        assert steps[0].get("read_only", True)
        content = case.files[".lando.yml"].decode()
        if case.name.startswith("selector/"):
            path, expected = SELECTORS[case.name.split("/")[2]]
            encoded = json.dumps(expected, separators=(",", ":"))
            outcome = run(binary, content, selector=path, expected=encoded,
                          merged=case.name.startswith("selector/merged/"))
            assert outcome == ("missing" if expected is None else "found"), case.name
            counts["selector"] += 1
            continue
        envelope = json.loads(steps[0]["stdout"])
        file = str(work / "fixture/synthetic app/.lando.yml")
        outcome = run(binary, content, file)
        if envelope["ok"]:
            assert outcome == "validated" and envelope["result"]["valid"], case.name
            counts["validated"] += 1
        elif case.name == "strict/version/invalid":
            assert outcome == "range:" + envelope["error"]["remediation"]
            counts["range"] += 1
        else:
            expected = {key: envelope["error"][key] for key in ("issues", "remediation")}
            assert outcome.startswith("{"), (case.name, outcome)
            assert json.loads(outcome) == expected, (case.name, outcome, expected)
            counts["rejected"] += 1
    assert counts == {"validated": 5, "rejected": 6, "range": 1, "selector": 36}
    print(counts)


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Run with assertions enabled")
    parser = argparse.ArgumentParser()
    parser.add_argument("reference", type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(dir="/tmp") as temp:
        work = Path(temp)
        compare(work, build(work), args.reference.resolve(strict=True))
