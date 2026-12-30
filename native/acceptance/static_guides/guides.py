"""Frozen read-only guide differential. Independent of the release gate."""

import argparse
import json
import os
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
from collections import Counter
from contextlib import suppress
from hashlib import sha256
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
from controls import missing_notices
from gate import REVISION, digest, environment, snapshot, staged_assets

PINS = {
    "inputs.sha256": "ecbd955d3fb294ae5c2d4d484469ee6b5e6db8616def0e154321e1d68c324c6f",
    "plan.json": "70a1e16f567869dcbfec62dfd851cecbb310fd5d7ea07900b76134d06c020c0e",
    "match.mjs": "11d2bcb2e9661a12fe022b1de94d7baf3c4eda893b7d1d702212374701d06fc3",
}
SOURCE = "5bf683e5abd7255b3ddf99f22a9fb049af075d9f2c1d6ae1a9d5df525af47d88"
REFERENCE = "ab266104cf0c155cf451ac4f566f47e615dbe26fb0cf357c0eccd856f5c845f8"
SIDES = ("reference", "candidate")


def require(ok, why):
    if not ok:
        raise ValueError(why)


def frozen(root=HERE):
    for name, expected in PINS.items():
        path = root / name
        require(not path.is_symlink() and digest(path) == expected, f"Changed {name}")
    plan = json.loads((root / "plan.json").read_bytes())
    counts = Counter()
    for case in plan:
        for step in case["steps"]:
            props = step["props"]
            kind = step["kind"]
            if kind == "Verify" and "errorTag" in props:
                kind = "tag"
            counts[kind] += 1
            if kind in ("Run", "Verify"):
                require(props["command"].startswith("lando "), "Not a CLI command")
                require(
                    props.get("env", {}) in ({}, {"LANDO_ROUTER_HTTPS_PORT": "80"}),
                    "Unexpected environment",
                )
            if kind == "Cleanup":
                require(not props, "Only empty cleanup steps are allowed")
    require(
        len(plan) == 28
        and counts
        == {"Run": 19, "Verify": 56, "UseFixture": 16, "tag": 5, "Cleanup": 4},
        "Unexpected plan",
    )
    return plan


def source_files(source):
    def git(*args):
        return subprocess.check_output(["git", *args], cwd=source).decode().strip()

    require(
        git("rev-parse", "HEAD") == REVISION and not git("status", "--porcelain"),
        "Wrong or dirty reference",
    )
    dist = source / "core/dist"
    require(
        (dist / "lando.source-digest").read_text().splitlines() == [SOURCE, REFERENCE]
        and digest(dist / "lando") == REFERENCE,
        "Wrong compiled reference receipt",
    )
    files = {}
    for line in (HERE / "inputs.sha256").read_text().splitlines():
        expected, name = line.split("  ")
        path = source / name
        require(path.resolve() == path and path.is_file(), f"Unsafe source {name}")
        data = path.read_bytes()
        require(sha256(data).hexdigest() == expected, f"Changed {name}")
        files[name] = data
    return files


def invoke(exe, props, app, env):
    # All 31 reviewed command strings use only literal, space-separated tokens.
    argv = props["command"].split(" ")[1:]
    with subprocess.Popen(
        [exe, *argv],
        cwd=app,
        env=env | props.get("env", {}),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        start_new_session=True,
    ) as proc:
        try:
            out, err = proc.communicate(timeout=30)
        except subprocess.TimeoutExpired:
            with suppress(ProcessLookupError):
                os.killpg(proc.pid, signal.SIGKILL)
            proc.communicate()
            raise
    require(proc.returncode >= 0, "CLI terminated by signal")
    return {"code": proc.returncode, "stdout": out.decode(), "stderr": err.decode()}


def observe(exe, case, root, files):
    root.mkdir()
    env = environment(root)
    (root / ".lando.stop").touch()
    app = root / "app"
    app.mkdir()
    rows = []
    for step in case["steps"]:
        p = step["props"]
        if step["kind"] == "UseFixture":
            name = f"docs/guides/{case['id']}/fixtures/{p['name']}/.lando.yml"
            (app / ".lando.yml").write_bytes(files[name])
        elif "command" in p:
            before = snapshot(root)
            row = invoke(exe, p, app, env)
            after = snapshot(root)
            # Timestamps and directory allocation vary between fresh fixtures.
            # Within each invocation even metadata-only changes fail the check.
            row["state"] = {k: [v[2], v[4]] for k, v in before.items()}
            row["unchanged"] = before == after
            rows.append(row)
            require(before == after, f"Fixture mutation in {case['name']}")
    shutil.rmtree(root)
    return rows


def tag(row):
    if not row["code"]:
        return None
    for text in (row["stdout"], row["stderr"]):
        with suppress(ValueError, AttributeError, IndexError, TypeError):
            obj = json.loads(text)
            found = (
                obj.get("error", {}).get("_tag")
                or (obj.get("errors") or [{}])[0].get("code")
                or obj.get("code")
            )
            if found:
                return found
        with suppress(ValueError, AttributeError, TypeError):
            frame = json.loads(text.rstrip().split("\n")[-1])
            if frame.get("_tag") == "result":
                found = frame.get("envelope", {}).get("error", {}).get("_tag")
                if found:
                    return found
    match = re.search(
        r"^code:[ \t]*([A-Za-z0-9_]+)[ \t]*$", row["stderr"], re.MULTILINE
    )
    return match[1] if match else None


UNSUPPORTED = (
    '{"apiVersion":"v4","command":"cli:native","ok":false,"error":{"_tag":"NativeUnsupportedError",'
    '"message":"This operation is unavailable in the native preview.","remediation":"This build cannot do this. Change or remove the options you passed, or use another command."},'
    '"warnings":[],"deprecations":[]}'
)
REFUSALS = {
    (UNSUPPORTED + "\n", ""),
    ('{"_tag":"result","envelope":' + UNSUPPORTED + "}\n", ""),
    (
        "",
        "This operation is unavailable in the native preview. This build cannot do this. Change or remove the options you passed, or use another command.\n",
    ),
}


def classify(a, b):
    if not b["unchanged"] or a["state"] != b["state"]:
        return "different"
    if a == b:
        return "exact"
    if b["code"] == 2 and (b["stdout"], b["stderr"]) in REFUSALS:
        return "unsupported"
    return "different"


def expected_state(case, hashes):
    state = {name: None for name in (".", "app", "home", "tmp")}
    state[".lando.stop"] = sha256(b"").hexdigest()
    for step in case["steps"]:
        if step["kind"] == "UseFixture":
            fixture = step["props"]["name"]
            state["app/.lando.yml"] = hashes[
                f"docs/guides/{case['id']}/fixtures/{fixture}/.lando.yml"
            ]
    return state


def validate_row(row, expected):
    require(
        set(row) == {"code", "stdout", "stderr", "unchanged", "state"}
        and type(row["code"]) is int
        and 0 <= row["code"] <= 255
        and isinstance(row["stdout"], str)
        and isinstance(row["stderr"], str)
        and type(row["unchanged"]) is bool
        and isinstance(row["state"], dict)
        and row["state"].keys() == expected.keys()
        and all(
            isinstance(v, list)
            and len(v) == 2
            and type(v[0]) is int
            and v[1] == expected[key]
            and (stat.S_ISDIR(v[0]) if v[1] is None else stat.S_ISREG(v[0]))
            for key, v in row["state"].items()
        ),
        "Incomplete observation",
    )


def assertions(case, rows, matches):
    index = 0
    last = None
    failed = []
    for n, step in enumerate(case["steps"]):
        p = step["props"]
        if "errorTag" in p:
            if tag(last) != p["errorTag"]:
                failed.append(n)
        elif "command" in p:
            row = rows[index]
            index += 1
            if step["kind"] == "Run":
                last = row
            output_ok = next(matches) if "expect" in p else True
            if (
                row["code"] != p.get("expectExit", 0)
                or not output_ok
                or row["unchanged"] is not True
            ):
                failed.append(n)
    require(len(rows) == index, "Unexpected invocation count")
    return failed


def evaluate(plan, observations):
    require(plan == frozen(), "Plan changed before evaluation")
    require(len(plan) == len(observations), "Incomplete scenario set")
    hashes = {
        name: h
        for h, name in (
            line.split("  ")
            for line in (HERE / "inputs.sha256").read_text().splitlines()
        )
    }
    checks = []
    for case, pair in zip(plan, observations, strict=True):
        require(
            pair["scenario"] == case["id"] + "/" + case["name"], "Scenario order drift"
        )
        commands = [s["props"] for s in case["steps"] if "command" in s["props"]]
        expected = expected_state(case, hashes)
        for side in SIDES:
            for p, row in zip(commands, pair[side], strict=True):
                validate_row(row, expected)
                if "expect" in p:
                    checks.append([row["stdout"], p["expect"]["stdout"]])
    require(len(checks) == 112, "Missing output assertions")
    with tempfile.TemporaryDirectory() as tmp:
        env = {"HOME": tmp, "PATH": os.environ["PATH"], "BUN_INSTALL_AUTO": "disable"}
        require(
            subprocess.check_output(["bun", "--version"], cwd=tmp, env=env).strip()
            == b"1.5.0",
            "Expected Bun 1.5.0",
        )
        output = subprocess.check_output(
            ["bun", HERE / "match.mjs"],
            input=json.dumps(checks).encode(),
            cwd=tmp,
            env=env,
            timeout=30,
        )
    values = json.loads(output)
    require(
        len(values) == len(checks) and all(type(v) is bool for v in values),
        "Matcher error",
    )
    matches = iter(values)
    counts = Counter()
    results = {}
    for case, pair in zip(plan, observations, strict=True):
        errors = {side: assertions(case, pair[side], matches) for side in SIDES}
        statuses = [
            classify(a, b)
            for a, b in zip(pair["reference"], pair["candidate"], strict=True)
        ]
        if errors["reference"]:
            status = "reference-error"
            counts["unqualified"] += len(statuses)
        else:
            counts.update(statuses)
            status = (
                "pass"
                if set(statuses) == {"exact"} and not errors["candidate"]
                else "failed"
            )
        results[pair["scenario"]] = {
            "status": status,
            "steps": statuses,
            "failed_components": errors,
        }
    return {
        "scenarios": Counter(r["status"] for r in results.values()),
        "invocations": counts,
        "results": results,
    }


def harness():
    return {
        p.name: digest(p)
        for p in [Path(__file__), HERE.parent / "gate.py", HERE.parent / "controls.py"]
    }


def provenance(roots, entries):
    frozen()
    assets = staged_assets(roots, entries)
    require(digest(entries["reference"]) == REFERENCE, "Reference entry mismatch")
    require(not missing_notices(assets["candidate"]), "Missing notices")
    return {
        "revision": REVISION,
        "source": SOURCE,
        "inputs": PINS,
        "assets": assets,
        "harness": harness(),
    }


def collect(args, plan):
    source = args.source.resolve(strict=True)
    roots = {k: getattr(args, k).resolve(strict=True) for k in SIDES}
    entries = {
        "reference": roots["reference"] / "lando",
        "candidate": roots["candidate"] / args.candidate_entry,
    }
    require(
        Path(args.candidate_entry).name == args.candidate_entry,
        "Use a staged entry filename",
    )
    target = args.output.resolve()
    require(
        not target.exists()
        and not any(target.is_relative_to(x) for x in [source, *roots.values()]),
        "Choose a new report outside source and installs",
    )
    files = source_files(source)
    info = provenance(roots, entries)
    observations = []
    with tempfile.TemporaryDirectory() as tmp:
        for case in plan:
            pair = {
                side: observe(
                    entries[side], case, Path(tmp).resolve() / "fixture", files
                )
                for side in SIDES
            }
            observations.append(dict(scenario=case["id"] + "/" + case["name"], **pair))
    summary = evaluate(plan, observations)
    require(
        info == provenance(roots, entries) and files == source_files(source),
        "Inputs changed during run",
    )
    report = {"provenance": info, "observations": observations, "summary": summary}
    with os.fdopen(
        os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb"
    ) as f:
        f.write(json.dumps(report, indent=2).encode())
    print("Report SHA-256", digest(target))
    return summary


def replay(path, expected, plan):
    data = path.read_bytes()
    require(sha256(data).hexdigest() == expected, "Report digest mismatch")
    report = json.loads(data)
    info = report["provenance"]
    require(info["harness"] == harness(), "Harness changed since capture")
    require(
        info["revision"] == REVISION
        and info["source"] == SOURCE
        and info["inputs"] == PINS
        and info["assets"]["reference"]["files"]["lando"]["sha256"] == REFERENCE
        and not missing_notices(info["assets"]["candidate"]),
        "Wrong pins",
    )
    summary = evaluate(plan, report["observations"])
    require(
        summary == report["summary"], "Verdict disagrees with recorded observations"
    )
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    run = modes.add_parser("run")
    for name in ("source", "reference", "candidate", "output"):
        run.add_argument(name, type=Path)
    run.add_argument("--candidate-entry", default="lando")
    check = modes.add_parser("replay")
    check.add_argument("report", type=Path)
    check.add_argument("sha256")
    args = parser.parse_args()
    try:
        plan = frozen()
        summary = (
            collect(args, plan)
            if args.mode == "run"
            else replay(args.report, args.sha256, plan)
        )
    except (
        ValueError,
        OSError,
        KeyError,
        IndexError,
        TypeError,
        subprocess.SubprocessError,
    ) as e:
        parser.error(str(e))
    print(
        "Whole scenarios",
        dict(summary["scenarios"]),
        "Invocations",
        dict(summary["invocations"]),
    )
    if summary["scenarios"]["reference-error"]:
        return 2
    return int(summary["scenarios"]["pass"] != 28)


if __name__ == "__main__":
    raise SystemExit(main())
