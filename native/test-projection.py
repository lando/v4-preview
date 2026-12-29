"""Run supplemental config comparisons outside the official acceptance counts."""
import argparse
from collections import Counter
import json
from pathlib import Path
import runpy
import subprocess
import sys

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE / "acceptance"), str(HERE / "config")]
from cases import Case
from gate import execute
from projection_edges import pressure_cases


def require(ok, label):
    if not ok:
        raise SystemExit(label)


def invoke(work, binary, case, side):
    steps, error = execute(case, binary, work, side)
    label = f"{side} {case.name}"
    require(not error and len(steps) == 1, f"{label}: runner failure")
    step = steps[0]
    require(step.get("read_only", True) and not step["stderr"], f"{label}: writes or stderr")
    require(b"synthetic_private" not in step["stdout"], f"{label}: disclosed private input")
    return step, json.loads(step["stdout"])


def refused(step, doc):
    return (step["code"] == 2 and doc.get("ok") is False and "result" not in doc
            and doc.get("error", {}).get("_tag") == "NativeUnsupportedError")


def check_reference(case, step, doc, target, selector):
    require(step["code"] == case.steps[0][1] and doc["ok"] is (step["code"] == 0), case.name)
    if selector:
        layer = doc["result"]["layers"][0]
        require(("document" in layer) == (target == "found"), case.name)
        if selector == 'x-map["n"]':
            require(layer["document"] is None, "Reference lost null selection")
    elif target == "valid":
        require(doc["result"]["valid"] is True, case.name)
    else:
        error = doc["error"]
        require(error["_tag"] == "LandofileWriteValidationError"
                and error["issues"][0].get("reason", "generic") == target, case.name)


def guard_disclosures(work, binary):
    validate = "app:config:validate --format=json"
    select = "app:config --source raw --format=json --path "
    schedule = "services:\n  app:\n    schedule: [{name: demo, every: '99 * * * *', run: test}]"
    tests = [
        (validate, "services: {synthetic_private: {type: 17}}"),
        (validate, "x-data: &data [one]\nx-copy: *data"),
        (validate, "lando: 'bad synthetic_private'"),
        (validate, schedule.replace("demo", "synthetic_private")),
        (validate, schedule.replace("app", "synthetic_private")),
        (select + "x-map.token", "x-map: {token: synthetic_private}"),
        (select + "x-map", "x-map: {token: synthetic_private}"),
        (select + "services.web.environment.TOKEN", "services: {web: {environment: {TOKEN: synthetic_private}}}"),
    ]
    for source in ("raw", "merged"):
        for path in ("services", "services.web", 'services.web.environment["0"]'):
            tests.append((f"app:config --source {source} --format=json --path '{path}'",
                          'services: {web: {environment: {"0": synthetic_private}}}'))
    for index, (args, body) in enumerate(tests):
        case = Case(f"strict/disclosure/{index}", [(args, 2)], {".lando.yml": f"name: demo\n{body}\n".encode()})
        step, doc = invoke(work, binary, case, "candidate")
        require(refused(step, doc), f"{case.name}: expected refusal")
    print(f"{binary}: {len(tests)} disclosure controls refused")


def compare(work, reference, binaries):
    counts = {binary: Counter() for binary in binaries}
    for case, target, expected, selector in pressure_cases():
        baseline, doc = invoke(work, reference, case, "reference")
        check_reference(case, baseline, doc, target, selector)
        for binary, tally in counts.items():
            step, result = invoke(work, binary, case, "candidate")
            require(step["tree"] == baseline["tree"], f"{case.name}: tree changed")
            if refused(step, result):
                tally["refused", expected] += 1
                continue
            require(expected not in ("unknown", "suppressed"), f"{case.name}: unsupported input executed")
            require(step["code"] == baseline["code"] and step["stdout"] == baseline["stdout"],
                    f"{binary}: {case.name} mismatch")
            tally["exact", expected] += 1
    for binary, tally in counts.items():
        require(tally.total() == 123, "Unexpected supplemental case count")
        exact = sum(n for (status, _), n in tally.items() if status == "exact")
        print(f"{binary}: {exact}/123 exact, {123 - exact} refused, no mismatches", dict(tally))
        require(exact == 76, "Expected all 76 safely projectable cases")
        guard_disclosures(work, binary)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", type=Path, required=True)
    parser.add_argument("--candidate", type=Path, action="append")
    args = parser.parse_args()
    candidates = [path.resolve(strict=True) for path in args.candidate or [HERE / "dist/lando"]]
    fixture_root = runpy.run_path(str(HERE / "test-authored.py"))["fixture_root"]
    with fixture_root() as stage:
        subprocess.run(["cc", "-O2", HERE / "acceptance/measure.c", "-o", stage / "measure"], check=True)
        compare(stage, args.baseline.resolve(strict=True), candidates)
