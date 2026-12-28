"""Differential release evidence for two staged CLI installs on Linux."""

import argparse
import json
import math
import os
import platform
import re
import shlex
import shutil
import signal
import stat
import subprocess
import tempfile
from collections import Counter
from hashlib import sha256
from pathlib import Path

from cases import cases, slice_cases
from controls import (
    corrupt_tooling,
    index_files,
    missing_notices,
    reference_ok,
    refused,
    valid_indexes,
)
from next_cases import install_plugin, next_cases
from summary import coverage

REVISION = "48d4e918701ed311fcef13826167c09619fdc4f2"
HERE = Path(__file__).resolve().parent


def inventory(source):
    def git(*args):
        return subprocess.check_output(["git", *args], cwd=source).decode().strip()

    if git("rev-parse", "HEAD") != REVISION or git("status", "--porcelain"):
        raise ValueError(f"Use a clean disposable checkout of {REVISION}")
    if subprocess.check_output(["bun", "--version"]).strip() != b"1.5.0":
        raise ValueError("Reference requires Bun 1.5.0")
    data = json.loads(subprocess.check_output(["bun", HERE / "inventory.ts"], cwd=source))
    data["recipes"] = []
    data["templates"] = []
    data["fixtures"] = {}
    for path in git("ls-files", "-z", "docs/guides", "recipes", "templates").split("\0"):
        match = re.fullmatch(r"(docs/guides/(?:[^/]+/)?fixtures/[^/]+)/(.+)", path)
        if match:
            data["fixtures"].setdefault(match[1], []).append(match[2])
        if re.fullmatch(r"recipes/[^/]+/README.mdx", path):
            data["recipes"].append(path.split("/")[1])
        if re.fullmatch(r"templates/[^/]+/template.yml", path):
            data["templates"].append(path.split("/")[1])
    # A partial codegen or inventory must not silently narrow a green selection.
    expected = {
        "commands": 119,
        "recipes": 28,
        "templates": 8,
        "fixtures": 668,
        "scenarios": 1607,
        "tests": 4426,
        "selections": 63,
        "platforms": 6,
    }
    for key, count in expected.items():
        if len(data[key]) != count:
            raise ValueError(f"Expected {count} {key} at {REVISION}, got {len(data[key])}")
    if data["scenarios"].count(["app-lifecycle", "real-provider-loop", None]) != 1 or not all(
        line in data["lifecycleTest"]
        for line in (
            'process.env.LANDO_GUIDE_E2E === "1"',
            "hasLiveProviderSocket()",
            "ScenarioContextFactory.e2e(",
            '["lando","destroy","-y","--volumes"]',
        )
    ):
        raise ValueError("Missing gated real-provider-loop reference test")
    return data


def digest(path):
    with path.open("rb") as stream:
        h = sha256()
        for block in iter(lambda: stream.read(1048576), b""):
            h.update(block)
        return h.hexdigest()


def harness_hashes():
    return {
        name: digest(HERE / name)
        for name in (
            "gate.py",
            "cases.py",
            "next_cases.py",
            "controls.py",
            "summary.py",
            "inventory.ts",
            "measure.c",
        )
    }


def manifest(exe, root):
    if not exe.resolve().is_relative_to(root.resolve()) or exe.resolve() != exe:
        raise ValueError(f"Entry outside install or symlinked: {exe}")
    if not exe.is_file() or not os.access(exe, os.X_OK):
        raise ValueError(f"Expected a staged executable: {exe}")
    files = {}
    for path in sorted(root.rglob("*")):
        if path.is_symlink() or not (path.is_file() or path.is_dir()):
            raise ValueError(f"Stage regular files only: {path}")
        if path.is_file():
            files[str(path.relative_to(root))] = {"bytes": path.stat().st_size, "sha256": digest(path)}
    return {
        "entry": str(exe.relative_to(root)),
        "files": files,
        "bytes": sum(f["bytes"] for f in files.values()),
    }


def staged_assets(roots, installs):
    reference, candidate = roots["reference"].resolve(), roots["candidate"].resolve()
    if reference.is_relative_to(candidate) or candidate.is_relative_to(reference):
        raise ValueError("Use disjoint install roots")
    assets = {side: manifest(path, roots[side]) for side, path in installs.items()}
    if installs["reference"].samefile(installs["candidate"]):
        raise ValueError("Use two distinct staged entries")
    return assets


def environment(root):
    home = root / "home"
    home.mkdir()
    (root / "tmp").mkdir()
    return {
        "HOME": str(home),
        "PATH": "/usr/bin:/bin",
        "LANG": "C",
        "TZ": "UTC",
        "NO_COLOR": "1",
        "TMPDIR": str(root / "tmp"),
        "XDG_CONFIG_HOME": str(home / "xdg"),
        "GIT_CONFIG_GLOBAL": str(home / "gitconfig"),
        "GIT_CONFIG_NOSYSTEM": "1",
        "LANDO_CONFIG__TELEMETRY__ENABLED": "false",
        "LANDO_SHELL_PROFILE": str(home / "profile"),
        "LANDO_USER_CONF_ROOT": str(home / "conf"),
        "LANDO_USER_CACHE_ROOT": str(home / "cache"),
        "LANDO_USER_DATA_ROOT": str(home / "data"),
        "LANDO_SYSTEM_PLUGIN_ROOT": str(home / "plugins"),
    }


def snapshot(root):
    files = {}
    if not root.exists() and not root.is_symlink():
        return files
    children = () if root.is_symlink() else root.rglob("*")
    for path in (root, *children):
        info = path.lstat()
        content = None
        if stat.S_ISREG(info.st_mode):
            content = digest(path)
        elif stat.S_ISLNK(info.st_mode):
            content = os.readlink(path)
        files[str(path.relative_to(root))] = (
            info.st_mtime_ns,
            info.st_ctime_ns,
            info.st_mode,
            info.st_size,
            content,
        )
    return files


def execute(case, exe, work, side="candidate"):
    root = work / "fixture"
    if root.exists():
        shutil.rmtree(root)
    root.mkdir()
    (root / ".lando.stop").touch()
    app = root / "synthetic app"
    cwd = app / "nested" if case.nested else app
    cwd.mkdir(parents=True)
    for name, body in case.files.items():
        (app / name).write_bytes(body)
    env = environment(root)
    if case.plugin:
        env["BUN_CONFIG_NO_INSTALL"] = "1"
    plugins = install_plugin(env, app, case.plugin) if case.plugin else None
    readonly = case.name.startswith(("selector/", "strict/", "catalog/", "installed/"))
    result = []
    for i, (command, _) in enumerate(case.steps):
        if i in case.edits:
            path, content = case.edits[i]
            if (app / path).resolve() != app / path:
                return result, "cannot mutate a symlinked fixture"
            (app / path).write_bytes(content)
        if i == case.corrupt_before:
            corrupted = corrupt_tooling(root, app, side)
        argv = shlex.split(command)
        tab = argv[0] == "__internal:complete"
        before = snapshot(root) if tab else None
        app_state = snapshot(app) if readonly else None
        plugin_state = snapshot(plugins) if plugins else None
        stats = work / "stats"
        stats.unlink(missing_ok=True)
        with subprocess.Popen(
            [work / "measure", stats, exe, *argv],
            env=env,
            cwd=cwd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=True,
        ) as proc:
            try:
                out, err = proc.communicate(timeout=20)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, signal.SIGKILL)
                proc.communicate()
                return result, "timeout"
        if not stats.exists() or proc.returncode >= 125 or proc.returncode < 0:
            return result, f"runner failure, signal or exec failure ({proc.returncode})"
        ns, kib = map(int, stats.read_text().split())
        tree = {}
        for path in sorted(app.rglob("*")):
            name = str(path.relative_to(app))
            if path.is_symlink():
                tree[name] = ["link", os.readlink(path)]
            elif path.is_dir():
                tree[name] = ["dir"]
            elif path.is_file():
                tree[name] = [path.stat().st_mode & 0o777, digest(path)]
            else:
                return result, "unexpected special file"
        result.append(
            {"code": proc.returncode, "stdout": out, "stderr": err, "tree": tree, "ns": ns, "kib": kib}
        )
        if i == case.corrupt_before:
            result[-1]["corruption_applied"] = corrupted
        if tab:
            result[-1]["read_only"] = before == snapshot(root)
        if (plugins and snapshot(plugins) != plugin_state) or (
            app_state is not None and snapshot(app) != app_state
        ):
            result[-1]["read_only"] = False
        if i in case.index_tasks:
            result[-1]["indexes"] = index_files(root, app, case.index_tasks[i])
    return result, None


def compare(case, pair, artifacts):
    rows = {}
    status = "pass"
    for label in ("reference", "candidate"):
        steps, error = pair[label]
        rows[label] = []
        if len(steps) != len(case.steps) and not error:
            error = "incomplete workflow"
        for i, step in enumerate(steps):
            row = step.copy()
            for stream in ("stdout", "stderr"):
                blob = row.pop(stream)
                key = sha256(blob).hexdigest()
                (artifacts / key).write_bytes(blob)
                row[stream] = key
            rows[label].append(row)
            if label == "reference":
                if (
                    not reference_ok(case, i, step)
                    or not step.get("read_only", True)
                    or not step.get("corruption_applied", True)
                ):
                    status = "reference-error"
            elif status == "pass" and refused(step):
                status = "unimplemented"
        if error:
            rows[label + "_error"] = error
            if status == "pass":
                status = label + "-error"
    changed = []
    for i, (a, b) in enumerate(zip(rows["reference"], rows["candidate"])):
        fields = [key for key in ("code", "stdout", "stderr", "tree") if a[key] != b[key]]
        if i in case.index_tasks and not valid_indexes(b.get("indexes", {})):
            fields.append("indexes")
            if status == "pass":
                status = "missing-index"
        if not b.get("corruption_applied", True):
            fields.append("corruption_applied")
        if not b.get("read_only", True):
            fields.append("read_only")
        if fields:
            changed.append([i, fields])
    if changed and status == "pass":
        status = "mismatch"
    return {"status": status, "changed": changed, **rows}


def percentiles(values):
    ordered = sorted(values)
    return {f"p{p}": ordered[math.ceil(p * len(values) / 100) - 1] for p in (50, 95)}


def benchmark(runs):
    if any(r["status"] == "reference-error" for r in runs):
        return {}
    sides = ["reference"]
    if all(r["status"] == "pass" for r in runs):
        sides.append("candidate")
    return {
        side: {key: percentiles([r[side][0][key] for r in runs]) for key in ("ns", "kib")} for side in sides
    }


def evaluate(report, samples):
    counts = report["counts"]
    timings = report["benchmarks"]
    assets = report["installs"]
    selected = counts.get("pass", 0) > 0 and set(counts) <= {"pass", "unselected"}
    return {
        "selected_cases": selected,
        "full_local_matrix": selected and "unselected" not in counts,
        "installed_bytes_reduced": assets["candidate"]["bytes"] < assets["reference"]["bytes"],
        "selected_latency_reduced": bool(timings)
        and samples >= 20
        and all(
            "candidate" in row and row["candidate"]["ns"][p] < row["reference"]["ns"][p]
            for row in timings.values()
            for p in ("p50", "p95")
        ),
        "platform_coverage": all(s == "exercised" for s in report["platforms"].values()),
        "evidence_complete": not report["unverified"],
    }


def select_cases(data, source, suite, pattern):
    plan = list(cases(data, source))
    if len(plan) != 941:
        raise ValueError(f"Expected 941 legacy cases, got {len(plan)}")
    legacy = {c.name for c in plan}
    plan.extend(slice_cases(data))
    if len(plan) != 993:
        raise ValueError(f"Expected 993 total cases, got {len(plan)}")
    pools = {
        "prior": plan.copy(),
        "legacy": [c for c in plan if c.name in legacy],
        "slice": [
            c
            for c in plan
            if c.name not in legacy
            or c.name.startswith(("cli/", "recipe/", "recipes/", "completion/", "discovery/"))
        ],
    }
    additions = list(next_cases(data, source))
    if len(additions) != 99:
        raise ValueError(f"Expected 99 new cases, got {len(additions)}")
    pools["next"] = [
        c for c in plan if c.name.startswith(("authored/", "validate/", "recipe/", "recipes/", "template/"))
    ] + additions
    plan.extend(additions)
    pools["all"] = plan
    selected = sorted((c for c in pools[suite] if pattern.search(c.name)), key=lambda c: c.benchmark)
    if not selected or len({c.name for c in plan}) != len(plan):
        raise ValueError("Empty selection or duplicate cases")
    return plan, selected, legacy, pools["prior"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ("source", "reference", "candidate", "output"):
        parser.add_argument(arg, type=lambda s: Path(s).absolute())
    parser.add_argument("--reference-entry", default="lando")
    parser.add_argument("--candidate-entry", default="lando")
    parser.add_argument("--check", choices=["release", "selected"], default="release")
    parser.add_argument("--suite", choices=["all", "legacy", "slice", "prior", "next"], default="all")
    parser.add_argument("--samples", type=int, default=20)
    parser.add_argument("--select", default=".*", help="case name regex, always report exclusions")
    args = parser.parse_args()
    if args.samples < 1:
        parser.error("Need positive sample count")
    if platform.system() != "Linux":
        parser.error("Measurement runner currently supports Linux only")
    harness = harness_hashes()
    data = inventory(args.source)
    roots = {"reference": args.reference, "candidate": args.candidate}
    installs = {
        "reference": args.reference / args.reference_entry,
        "candidate": args.candidate / args.candidate_entry,
    }
    if any(args.output.resolve().is_relative_to(p.resolve()) for p in roots.values()):
        parser.error("Output must be outside both staged roots")
    assets = staged_assets(roots, installs)
    receipt = (args.source / "core/dist/lando.source-digest").read_text().splitlines()
    if receipt != [data["sourceDigest"], digest(installs["reference"])] or receipt[1] != digest(
        args.source / "core/dist/lando"
    ):
        parser.error("Reference does not match the checkout's compiled entry and build receipt")
    try:
        plan, selected, legacy, prior = select_cases(data, args.source, args.suite, re.compile(args.select))
    except (ValueError, re.error) as error:
        parser.error(str(error))
    args.output.mkdir(mode=0o700)
    artifacts = args.output / "streams"
    artifacts.mkdir()
    (args.output / "inventory.json").write_text(json.dumps(data, indent=2))
    results = {c.name: {"status": "unselected"} for c in plan}
    timings = {}
    with tempfile.TemporaryDirectory() as temp:
        work = Path(temp).resolve()
        subprocess.run(
            ["cc", "-O2", "-Wall", "-Werror", HERE / "measure.c", "-o", work / "measure"], check=True
        )
        for n, case in enumerate(selected):
            runs = []
            for i in range(args.samples if case.benchmark else 1):
                order = reversed(installs) if (n + i) % 2 else installs
                pair = {side: execute(case, installs[side], work, side) for side in order}
                runs.append(compare(case, pair, artifacts))
            status = next((r["status"] for r in runs if r["status"] != "pass"), "pass")
            results[case.name] = {"status": status, "steps": case.steps, "runs": runs}
            if case.edits:
                results[case.name]["edits_before_step"] = {
                    index: {"path": path, "bytes": len(body), "sha256": sha256(body).hexdigest()}
                    for index, (path, body) in case.edits.items()
                }
            if case.benchmark:
                timings[case.name] = benchmark(runs)
            if n % 50 == 0:
                print(n, case.name, status, flush=True)
    host = "linux-" + {"x86_64": "x64", "aarch64": "arm64"}.get(platform.machine(), platform.machine())
    report = {
        "revision": REVISION,
        "receipt": receipt,
        "installs": assets,
        "host": host,
        "platforms": {p: "exercised" if p == host else "missing" for p in data["platforms"]},
        "counts": Counter(r["status"] for r in results.values()),
        "benchmarks": timings,
        "cases": results,
    }
    report["harness_sha256"] = harness
    report["strict_false_acceptance"] = [
        name
        for name, case in results.items()
        if name.startswith("strict/")
        and name.endswith("/invalid")
        and any(
            run["status"] == "mismatch" and run["candidate"][0]["code"] == 0 for run in case.get("runs", [])
        )
    ]
    report["samples"] = args.samples
    report["inventory_sha256"] = digest(args.output / "inventory.json")
    report["unverified"] = {
        "guide_scenarios": len(data["scenarios"]),
        "test_files": len(data["tests"]),
        "test_selections": len(data["selections"]),
        "provider_lifecycle": "unimplemented",
        "production_packaging": "unknown",
        "remote_template_index": "unverified",
        "interactive_terminal": "unverified",
    }
    report.update(coverage(plan, results, legacy))
    old = coverage(prior, results, legacy)
    report["prior_993"] = {key: old[key] for key in ("functional_cases", "contract_counts")}
    report["prior_993"]["counts"] = Counter(results[c.name]["status"] for c in prior)
    report["suite"] = args.suite
    report["selection"] = args.select
    report["missing_or_modified_notices"] = missing_notices(assets["candidate"])
    report["checks"] = evaluate(report, args.samples)
    report["checks"]["blood_notices"] = not report["missing_or_modified_notices"]
    report["checks"]["reference_controls"] = all(
        run["status"] != "reference-error" for case in results.values() for run in case.get("runs", [])
    )
    report["checks"]["harness_unchanged"] = harness == harness_hashes()
    report["checks"]["assets_unchanged"] = assets == staged_assets(roots, installs)
    report["release"] = "pass" if all(report["checks"].values()) else "blocked"
    (args.output / "report.json").write_text(json.dumps(report, indent=2))
    print("Functional cases", report["functional_cases"], "contracts", report["contract_counts"])
    print("Marker probes", report["families"].get("marker"), "release", report["release"])
    if args.check == "selected":
        required = ("selected_cases", "assets_unchanged", "blood_notices", "harness_unchanged")
        return int(not all(report["checks"][key] for key in required))
    return int(report["release"] != "pass")


if __name__ == "__main__":
    raise SystemExit(main())
