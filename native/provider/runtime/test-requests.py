"""Capture provider wire traffic against disposable, in-memory engines."""

import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
from request_capture import AppliedInput, PinnedFile, Recorder, Sandbox, Step
from request_compare import ReadCounts, compare_phases
HERE = Path(__file__).resolve().parent
NATIVE = HERE.parents[1]
HELPER = "core/container-helper/dist/linux-x64/lando-container-helper"


def fixture_env(path, version, home):
    temporary = path / "tmp"
    temporary.mkdir()
    return {
        "PATH": os.environ["PATH"],
        "HOME": str(home),
        "TMPDIR": str(temporary),
        "LANDO_USER_CONF_ROOT": str(path / "config"),
        "LANDO_USER_DATA_ROOT": str(path / "data"),
        # The native probe's mutation lock derives this from the plan's data root.
        "LANDO_USER_CACHE_ROOT": str(path / "data" / "cache"),
        "LANDO_SYSTEM_PLUGIN_ROOT": str(path / "plugins"),
        "LANDO_CORE_VERSION": version,
    }


def read_plan(path, app, ref, env, workspace):
    if path is not None:
        return json.loads(path.read_text())
    process = Sandbox(ref, env, workspace).invoke(["bun", ref / "native/acceptance/oracle/plan.ts", app])
    try:
        return json.loads(process["stdout"])
    except ValueError:
        return {"ok": False, "plannerProcess": process}


def native_admission(binary, app, sandbox, socket, dialects):
    outcomes = {}
    for dialect in dialects:
        provider = "docker" if dialect == "docker" else "lando"
        env = {**sandbox.env, "LANDO_PROVIDER": provider, "DOCKER_HOST": f"unix://{socket}"}
        process = Sandbox(app, env, sandbox.writable).invoke([binary, "start", "--format=json"])
        try:
            value = json.loads(process["stdout"].splitlines()[-1])
            error = value.get("envelope", value).get("error", {})
        except (IndexError, ValueError):
            error = {}
        tag = error.get("_tag")
        outcome = (
            "started" if process["exit"] == 0 else
            "reached-provider" if tag in ("ProviderUnavailableError", "NoProviderInstalledError", "ContainerHelperUnavailableError") else
            "refused" if tag else "not-recordable"
        )
        outcomes[dialect] = {"outcome": outcome, "tag": tag, "process": process}
    return outcomes


def run_case(source, stored, workspace, ref, probe, helper, version, dialects, lifecycle, cli, pinned_cache):
    workspace.mkdir()
    app = workspace / "app"
    shutil.copytree(source, app, symlinks=True)
    host = workspace / "host"
    host.mkdir()
    env = fixture_env(host, version, workspace.parent / "home")
    result = read_plan(stored, app, ref, env, workspace.parent)
    if not result["ok"]:
        return {"planner": result, "nativeAdmission": native_admission(
            cli, app, Sandbox(ref, env, workspace.parent), workspace / "absent.sock", dialects,
        )}
    saved = result["plan"]
    old_root = saved["root"]
    old_data = saved["identity"]["dataRoot"]
    data = host / "data"
    owner_key = sha256(f"owner\0{app}".encode()).hexdigest()
    plan_text = (
        json.dumps(saved)
        .replace(old_root, str(app))
        .replace(old_data, str(data))
        .replace(saved["identity"]["ownerKey"], owner_key)
    )
    pins = {
        PinnedFile(item["contextName"], item["sha256"])
        for service in saved["services"].values()
        for step in service.get("extensions", {}).get("@lando/core/service-features", {}).get("buildSteps", [])
        if step.get("phase") == "build"
        for item in step.get("acquisitions", [])
        if item.get("kind") == "file"
    }
    missing = set()
    shutil.rmtree(host)
    for dialect in dialects:
        for side in ("reference", "native"):
            host.mkdir()
            shutil.rmtree(app)
            shutil.copytree(source, app, symlinks=True)
            env = fixture_env(host, version, workspace.parent / "home")
            env["LANDO_CONTAINER_HELPER_DIR"] = str(helper.parent.parent)
            for pin in pins:
                if pinned_cache is None or not pin.seed(pinned_cache, host, reference=side == "reference"):
                    missing.add(pin.name)
            plan = json.loads(plan_text)
            plan.pop("engineIdentity", None)
            plan.get("extensions", {}).pop("@lando/core/engine-identity", None)
            provider = "docker" if dialect == "docker" else "lando"
            plan["provider"] = provider
            for service in plan["services"].values():
                service["provider"] = provider
                for mount in service.get("mounts", []):
                    if mount["type"] != "bind":
                        continue
                    certificate = Path(mount["source"]).resolve()
                    if (certificate.parent == data / "certs" / "services" / owner_key
                            and Path(mount["target"]).is_relative_to("/etc/lando/certs")
                            and certificate.suffix in (".crt", ".key", ".pem")):
                        # Provider apply is downstream of certificate publication.
                        certificate.parent.mkdir(parents=True, exist_ok=True)
                        certificate.write_bytes(b"recording-engine fixture\n")
            plan_path = workspace / f"{dialect}.json"
            plan_path.write_text(json.dumps(plan))
            socket = workspace / "engine.sock"
            if side == "reference":
                command = ["bun", ref / "native/provider/runtime/request-reference.ts", plan_path, socket, dialect]
                steps = [Step(name, [*command, action]) for name, action in lifecycle]
            else:
                receipt = data / "plugin-state" / "@lando" / f"provider-{provider}" / "applied-plans" / f"{plan['id']}.json"
                applied = AppliedInput(receipt, workspace / f"{dialect}-applied.json")
                flags = [f"--helper-bin={helper}", f"--cache-root={env['LANDO_USER_CACHE_ROOT']}"]
                if pinned_cache is not None:
                    flags.append(f"--acquisition-root={host / 'acquisitions'}")
                flags += ["--docker"] if dialect == "docker" else []
                steps = []
                for name, action in lifecycle:
                    if action in ("apply", "restart"):
                        command = [probe, plan_path, socket, action, *flags]
                    elif action == "stop":
                        command = [probe, applied.plan, socket, "stop", *flags]
                    else:
                        command = [probe, applied.plan, socket, "destroy", *flags]
                        if action == "keep-data":
                            command.append("--no-volumes")
                    steps.append(Step(name, command, None if action in ("apply", "restart") else applied))
            completion = frozenset(
                dep["service"] for service in plan["services"].values()
                for dep in service.get("dependsOn", []) if dep["condition"] == "service_completed_successfully"
            )
            results = Recorder(socket, completion, dialect == "docker").capture(Sandbox(ref, env, workspace.parent), steps)
            for name, captured in results.items():
                suffix = "" if name == "apply" else f"-{name}"
                (workspace / f"{dialect}-{side}{suffix}.json").write_text(json.dumps(captured, indent=2))
            shutil.rmtree(host)
    return {"missingPinnedFiles": sorted(missing)} if missing else {}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--oracle", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--probe", type=Path, required=True)
    parser.add_argument("--native-cli", type=Path, default=NATIVE / "dist/lando")
    parser.add_argument("--lifecycle", action="store_true")
    parser.add_argument("--dialect", choices=["docker", "podman"], action="append")
    parser.add_argument("--case", action="append")
    parser.add_argument("--jobs", type=int, choices=range(1, 4), default=3)
    parser.add_argument("--pinned-file-cache", type=Path, help="Read-only source cache file/ directory to seed pinned inputs")
    parser.add_argument("corpus", type=Path, nargs="+")
    args = parser.parse_args()
    output = args.output.resolve()
    oracle = args.oracle.resolve()
    probe = args.probe.resolve()
    cli = args.native_cli.resolve()
    dialects = args.dialect or ["docker", "podman"]
    run = {
        "oracle": str(oracle),
        "probe": sha256(probe.read_bytes()).hexdigest(),
        "cli": sha256(cli.read_bytes()).hexdigest(),
        "dialects": dialects,
        "lifecycle": args.lifecycle,
        "corpora": [str(corpus.resolve()) for corpus in args.corpus],
        "pinnedCache": str(args.pinned_file_cache.resolve()) if args.pinned_file_cache else None,
    }
    output.mkdir(mode=0o700, exist_ok=True)
    manifest = output / "run.json"
    if manifest.exists():
        if json.loads(manifest.read_text()) != run:
            parser.error("output belongs to a different run; use a new output directory")
    elif any(output.iterdir()):
        parser.error("output directory is not empty and has no run manifest")
    else:
        manifest.write_text(json.dumps(run, indent=2))
    (output / "home").mkdir(exist_ok=True)
    version = json.loads((oracle / "engine/package.json").read_text())["version"]
    ref = output / "ref"
    adapter = ref / "native/provider/runtime"
    adapter.mkdir(parents=True, exist_ok=True)
    shutil.copy2(HERE / "request-reference.ts", adapter)
    planner = ref / "native/acceptance/oracle"
    planner.mkdir(parents=True, exist_ok=True)
    for name in ("plan.ts", "plan_app.ts"):
        shutil.copy2(NATIVE / "acceptance/oracle" / name, planner)
    for name in ("core", "engine", "node_modules", "plugins", "sdk"):
        link = ref / name
        if not link.is_symlink():
            link.symlink_to(oracle / name, target_is_directory=True)
    steps = [("apply", "apply")]
    if args.lifecycle:
        steps += [("warm-start", "apply"), ("restart", "restart"), ("stop", "stop"), ("resume", "apply"),
                  ("keep-data", "keep-data"), ("recreate", "apply"), ("destroy", "destroy")]
    cases = []
    for corpus in args.corpus:
        for i, app in enumerate(sorted((corpus / "apps").iterdir())):
            if not app.is_dir() or (args.case and app.name not in args.case):
                continue
            stored = corpus / "o" / f"{app.name}.json"
            workspace = output / f"{corpus.name}-{i}"
            cases.append((app, stored if stored.exists() else None, workspace))
    if len({workspace for _, _, workspace in cases}) != len(cases):
        parser.error("corpora must have distinct directory names")

    def record(case):
        app, stored, workspace = case
        completed = workspace / "result.json"
        if completed.exists():
            previous = json.loads(completed.read_text())
            if previous["fixture"] != app.name:
                raise SystemExit(f"{workspace}: corpus order changed; use a new output directory")
            return previous["counts"]
        if workspace.exists():
            # A partial fixture cannot resume an in-memory engine's state.
            shutil.rmtree(workspace)
        result = run_case(app, stored, workspace, ref, probe, oracle / HELPER,
                          version, dialects, steps, cli, args.pinned_file_cache)
        counts = Counter()
        phases: dict[str, str] = {}
        read_counts: dict[str, dict[str, ReadCounts]] = {}
        if "planner" not in result:
            for dialect in dialects:
                compared, reads = compare_phases(workspace, dialect, [name for name, _ in steps])
                phases.update(compared)
                read_counts.update(reads)
            counts.update(f"{phase}: {outcome}" for phase, outcome in phases.items())
        else:
            category = "planner-process-error" if "plannerProcess" in result["planner"] else "planner-refusal"
            counts[category] += 1
            for dialect, native in result["nativeAdmission"].items():
                counts[f"{dialect} after planner refusal: {native['outcome']}"] += 1
        pending = completed.with_suffix(".tmp")
        pending.write_text(json.dumps({
            "fixture": app.name, "counts": counts, "reads": read_counts, **result, **phases,
        }, indent=2))
        pending.replace(completed)
        return counts

    counts = Counter()
    with ThreadPoolExecutor(max_workers=args.jobs) as pool:
        for result in pool.map(record, cases):
            counts.update(result)
    print(json.dumps(counts, indent=2))
    if not counts:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
