"""Capture provider wire traffic against disposable, in-memory engines."""

import argparse
from base64 import b64decode
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from difflib import unified_diff
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryFile
from threading import Thread

from request_engine import Engine
HERE = Path(__file__).resolve().parent
NATIVE = HERE.parents[1]
HELPER = "core/container-helper/dist/linux-x64/lando-container-helper"


def invoke(command, cwd, env, workspace):
    with TemporaryFile() as stdout, TemporaryFile() as stderr:
        try:
            run = subprocess.run(
                ["bwrap", "--unshare-net", "--ro-bind", "/", "/", "--tmpfs", "/run",
                 "--dev", "/dev", "--proc", "/proc", "--bind", str(workspace), str(workspace),
                 "--die-with-parent", "--", *map(str, command)],
                cwd=cwd, env=env, stdout=stdout, stderr=stderr, timeout=30,
            )
            code = run.returncode
        except subprocess.TimeoutExpired:
            code = None
        stdout.seek(0)
        stderr.seek(0)
        return {"exit": code, "stdout": stdout.read().decode(errors="replace"),
                "stderr": stderr.read().decode(errors="replace")}


def capture(command, cwd, env, workspace, socket, plan):
    completion = frozenset(
        dependency["service"] for service in plan["services"].values()
        for dependency in service.get("dependsOn", [])
        if dependency["condition"] == "service_completed_successfully"
    )
    with Engine(str(socket), completion) as engine:
        server = Thread(target=engine.serve_forever, kwargs={"poll_interval": 0.01})
        server.start()
        try:
            result = invoke(command, cwd, env, workspace)
        finally:
            engine.shutdown()
            server.join()
            socket.unlink()
        return {**result, "requests": engine.requests, "unhandled": engine.unhandled}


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
    process = invoke(["bun", ref / "native/acceptance/oracle/plan.ts", app],
                     ref, env, workspace)
    try:
        return json.loads(process["stdout"])
    except ValueError:
        return {"ok": False, "plannerProcess": process}


def run_case(source, stored, workspace, ref, probe, helper, version, dialects):
    workspace.mkdir()
    app = workspace / "app"
    shutil.copytree(source, app, symlinks=True)
    host = workspace / "host"
    host.mkdir()
    env = fixture_env(host, version, workspace.parent / "home")
    result = read_plan(stored, app, ref, env, workspace.parent)
    if not result["ok"]:
        return {"planner": result}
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
    shutil.rmtree(host)
    for dialect in dialects:
        for side in ("reference", "native"):
            host.mkdir()
            shutil.rmtree(app)
            shutil.copytree(source, app, symlinks=True)
            env = fixture_env(host, version, workspace.parent / "home")
            env["LANDO_CONTAINER_HELPER_DIR"] = str(helper.parent.parent)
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
                command = ["bun", ref / "native/provider/runtime/request-reference.ts",
                           plan_path, socket, dialect]
            else:
                command = [probe, plan_path, socket, "apply", f"--helper-bin={helper}",
                           f"--cache-root={env['LANDO_USER_CACHE_ROOT']}"]
                if dialect == "docker":
                    command.append("--docker")
            result = capture(command, ref, env, workspace.parent, socket, plan)
            (workspace / f"{dialect}-{side}.json").write_text(json.dumps(result, indent=2))
            shutil.rmtree(host)
    return {}


def status(result):
    if result["unhandled"]:
        return "unhandled"
    if result["exit"] is None:
        return "timeout"
    if result["exit"] != 0:
        if "bwrap:" in result["stderr"] or result["stderr"].startswith("error: Cannot find"):
            return "harness-error"
        if "plan admission failed" in result["stderr"] or "plan decode failed" in result["stderr"]:
            return "plan-refusal"
        return "refusal"
    return "applied" if result["requests"] else "empty"


def trace_lines(result):
    for request in result["requests"]:
        body = b64decode(request["bodyBase64"])
        try:
            decoded = json.loads(body) if body else None
        except (UnicodeDecodeError, ValueError):
            decoded = {"sha256": sha256(body).hexdigest(), "bytes": len(body)}
        yield json.dumps({
            "method": request["method"],
            "path": request["path"],
            "query": request["query"],
            "body": decoded,
        }, sort_keys=True) + "\n"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--oracle", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--probe", type=Path, required=True)
    parser.add_argument("--dialect", choices=["docker", "podman"], action="append")
    parser.add_argument("--case", action="append")
    parser.add_argument("--jobs", type=int, default=4)
    parser.add_argument("corpus", type=Path, nargs="+")
    args = parser.parse_args()
    output = args.output.resolve()
    output.mkdir(mode=0o700)
    (output / "home").mkdir()
    oracle = args.oracle.resolve()
    version = json.loads((oracle / "engine/package.json").read_text())["version"]
    ref = output / "ref"
    adapter = ref / "native/provider/runtime"
    adapter.mkdir(parents=True)
    shutil.copy2(HERE / "request-reference.ts", adapter)
    planner = ref / "native/acceptance/oracle"
    planner.mkdir(parents=True)
    for name in ("plan.ts", "plan_app.ts"):
        shutil.copy2(NATIVE / "acceptance/oracle" / name, planner)
    for name in ("core", "engine", "node_modules", "plugins", "sdk"):
        (ref / name).symlink_to(oracle / name, target_is_directory=True)
    dialects = args.dialect or ("docker", "podman")
    cases = []
    for corpus in args.corpus:
        for i, app in enumerate(sorted((corpus / "apps").iterdir())):
            if not app.is_dir() or (args.case and app.name not in args.case):
                continue
            stored = corpus / "o" / f"{app.name}.json"
            workspace = output / f"{corpus.name}-{i}"
            cases.append((app, stored if stored.exists() else None, workspace))

    def record(case):
        app, stored, workspace = case
        result = run_case(app, stored, workspace, ref, args.probe.resolve(), oracle / HELPER,
                          version, dialects)
        counts = Counter()
        if not result:
            for dialect in dialects:
                left, right = (
                    json.loads((workspace / f"{dialect}-{side}.json").read_text())
                    for side in ("reference", "native")
                )
                pair = f"{status(left)}/{status(right)}"
                if pair == "applied/applied":
                    pair = "exact" if left["requests"] == right["requests"] else "different"
                result[dialect] = pair
                counts[f"{dialect}: {pair}"] += 1
                delta = unified_diff(list(trace_lines(left)), list(trace_lines(right)),
                                     fromfile="reference", tofile="native")
                (workspace / f"{dialect}.diff").write_text("".join(delta))
        else:
            category = "planner-process-error" if "plannerProcess" in result["planner"] else "planner-refusal"
            counts[category] += 1
        (workspace / "result.json").write_text(json.dumps({"fixture": app.name, **result}, indent=2))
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
