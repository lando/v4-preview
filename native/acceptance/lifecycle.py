#!/usr/bin/env python3
"""Live app lifecycle judge: run one or more recipes through a real engine.

Given a lando binary and a disposable engine home (created by new-engine.sh),
run init, start, info, exec, logs, an HTTP request, restart, rebuild, stop,
start again with retained data, and destroy.  Verify engine inventory after
every step, including that decoy resources survive.  Record each CLI step's
wall time and peak RSS through measure.c.

This driver never touches the user's real Lando roots: engine_home must be an
isolated root created by new-engine.sh.
"""

import argparse
import json
import os
import shlex
import shutil
import signal
import socket
import ssl
import subprocess
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
MEASURE_C = HERE / "measure.c"
ALPINE = "docker.io/library/alpine:3.20"

DEFAULT_RECIPES = ["hugo", "node-ts", "lamp", "django", "wordpress"]

# Per-recipe app content so the representative app actually serves HTTP.
CONTENT = {
    "hugo": {},
    "node-ts": {
        "server.js": (
            'const http = require("http");\n'
            'http.createServer((req, res) => {\n'
            '  res.writeHead(200, {"content-type": "text/plain"});\n'
            '  res.end("acceptance-node-ts\\n");\n'
            '}).listen(process.env.PORT || 3000, "0.0.0.0", () => console.log("acceptance node server"));\n'
        ),
        ".lando.local.yml": "services:\n  web:\n    command: node server.js\n",
    },
    "lamp": {"index.php": "<?php echo \"acceptance-lamp\\n\";\n"},
    "django": {
        "index.html": "acceptance-django\n",
        ".lando.local.yml": (
            "services:\n  web:\n    command: python -m http.server 8000 --bind 0.0.0.0\n"
        ),
    },
    "wordpress": {"index.php": "<?php echo \"acceptance-wordpress\\n\";\n"},
}

HTTP_MARKER = {
    "hugo": None,
    "node-ts": "acceptance-node-ts",
    "lamp": "acceptance-lamp",
    "django": "acceptance-django",
    "wordpress": "acceptance-wordpress",
}

# Preferred HTTP service (otherwise primary service / first active route).
HTTP_SERVICE = {"hugo": "builder"}


def die(message):
    raise SystemExit(f"lifecycle: {message}")


def compile_measure(work):
    out = Path(work) / "measure"
    subprocess.run(["cc", "-O2", "-Wall", "-Werror", str(MEASURE_C), "-o", str(out)], check=True)
    return out


class Engine:
    def __init__(self, home):
        self.home = Path(home).resolve()
        if not self.home.is_dir():
            die(f"engine home does not exist: {self.home}")
        self.runtime = self.home / ".local/share/lando/runtime"
        self.podman_bin = self.runtime / "bin/podman"
        self.socket = self.runtime / "run/podman.sock"
        if not self.podman_bin.is_file() or not self.socket.exists():
            die(f"not a live new-engine.sh home: {self.home}")
        self.url = f"unix://{self.socket}"

    def podman(self, *args, check=False, timeout=120):
        proc = subprocess.run(
            [str(self.podman_bin), "--url", self.url, *args],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
        if check and proc.returncode != 0:
            die(f"podman {' '.join(args)} failed: {proc.stderr.strip()}")
        return proc

    def podman_json(self, *args):
        proc = self.podman(*args, check=True)
        text = proc.stdout.strip()
        if not text:
            return []
        try:
            value = json.loads(text)
        except json.JSONDecodeError:
            value = [json.loads(line) for line in text.splitlines() if line.strip()]
        return value

    def inventory(self):
        containers = {}
        for row in self.podman_json("ps", "-a", "--format", "json"):
            names = row.get("Names") or []
            if isinstance(names, str):
                names = [names]
            cid = row.get("Id") or row.get("ID")
            containers[cid] = {
                "names": sorted(names),
                "state": (row.get("State") or row.get("Status") or "").lower(),
                "labels": row.get("Labels") or {},
            }
        networks = {
            row.get("name") or row.get("Name"): {
                "id": row.get("id") or row.get("ID"),
                "labels": row.get("labels") or row.get("Labels") or {},
            }
            for row in self.podman_json("network", "ls", "--format", "json")
        }
        volumes = {
            row.get("Name") or row.get("name"): {
                "driver": row.get("Driver"),
                "labels": row.get("Labels") or {},
            }
            for row in self.podman_json("volume", "ls", "--format", "json")
        }
        return {"containers": containers, "networks": networks, "volumes": volumes}


def names_containing(containers, prefix):
    found = {}
    for cid, row in containers.items():
        if any(name.startswith(prefix) for name in row["names"]):
            found[cid] = row
    return found


def app_view(inv, app):
    cprefix = f"lando-{app}--"
    vprefix = f"lando-{app}--"
    return {
        "containers": names_containing(inv["containers"], cprefix),
        "networks": {
            name: row
            for name, row in inv["networks"].items()
            if name == f"lando-{app}" or name.startswith(f"lando-{app}--")
        },
        "volumes": {
            name: row for name, row in inv["volumes"].items() if name.startswith(vprefix)
        },
    }


def reset_decoys(engine):
    for cid, row in engine.inventory()["containers"].items():
        if "acceptance-decoy" in row["names"]:
            engine.podman("rm", "-f", "acceptance-decoy")
    if "acceptance-decoy-net" in engine.inventory()["networks"]:
        engine.podman("network", "rm", "-f", "acceptance-decoy-net")
    if "acceptance-decoy-vol" in engine.inventory()["volumes"]:
        engine.podman("volume", "rm", "-f", "acceptance-decoy-vol")
    if engine.podman("image", "exists", ALPINE).returncode != 0:
        engine.podman("pull", "-q", ALPINE, check=True, timeout=600)
    engine.podman("network", "create", "acceptance-decoy-net", check=True)
    engine.podman("volume", "create", "acceptance-decoy-vol", check=True)
    engine.podman(
        "run", "-d", "--name", "acceptance-decoy", "--network", "acceptance-decoy-net",
        "--label", "acceptance.decoy=true", "-v", "acceptance-decoy-vol:/decoy",
        ALPINE, "sh", "-c", "sleep 3600",
        check=True,
    )
    snap = engine.inventory()
    decoys = {
        "containers": names_containing(snap["containers"], "acceptance-decoy"),
        "networks": {k: v for k, v in snap["networks"].items() if k == "acceptance-decoy-net"},
        "volumes": {k: v for k, v in snap["volumes"].items() if k == "acceptance-decoy-vol"},
    }
    if not decoys["containers"] or "acceptance-decoy-net" not in decoys["networks"] or "acceptance-decoy-vol" not in decoys["volumes"]:
        die("failed to create decoy resources")
    return decoys


def remove_decoys(engine):
    engine.podman("rm", "-f", "acceptance-decoy")
    engine.podman("network", "rm", "-f", "acceptance-decoy-net")
    engine.podman("volume", "rm", "-f", "acceptance-decoy-vol")


def decoys_intact(inv, decoys):
    problems = []
    current_c = names_containing(inv["containers"], "acceptance-decoy")
    if set(current_c) != set(decoys["containers"]):
        problems.append(f"decoy container set changed: {sorted(current_c)}")
    else:
        for cid, row in decoys["containers"].items():
            if current_c[cid]["state"] != "running":
                problems.append(f"decoy container state {current_c[cid]['state']}")
    if "acceptance-decoy-net" not in inv["networks"]:
        problems.append("decoy network missing")
    if "acceptance-decoy-vol" not in inv["volumes"]:
        problems.append("decoy volume missing")
    return problems


class Runner:
    def __init__(self, binary, engine, measure):
        self.binary = Path(binary).resolve()
        if not self.binary.is_file() or not os.access(self.binary, os.X_OK):
            die(f"binary is not executable: {self.binary}")
        self.engine = engine
        self.measure = measure
        self.uid = os.getuid()
        self.env = {
            "HOME": str(engine.home),
            "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
            "XDG_RUNTIME_DIR": f"/run/user/{self.uid}",
            "LANDO_TELEMETRY": "0",
            "TERM": "dumb",
            "LANG": "C.UTF-8",
        }
        self.steps = []
        self.current = None

    def run(self, app_dir, name, argv, timeout=600, expect_ok=True):
        fd, stats_name = tempfile.mkstemp(prefix="lifecycle-stats-")
        os.close(fd)
        stats = Path(stats_name)
        stats.unlink()
        cmd = [str(self.measure), str(stats), str(self.binary), *argv]
        start = time.monotonic_ns()
        proc = subprocess.Popen(
            cmd,
            cwd=app_dir,
            env=self.env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=True,
        )
        try:
            out, err = proc.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
            out, err = proc.communicate()
            return {"name": name, "argv": argv, "timeout": True, "wall_ms": (time.monotonic_ns() - start) / 1e6}
        wall_ms = (time.monotonic_ns() - start) / 1e6
        ns = kib = None
        if stats.exists():
            try:
                ns, kib = map(int, stats.read_text().split())
            finally:
                stats.unlink(missing_ok=True)
        envelope, events = parse_output(out, err)
        row = {
            "name": name,
            "argv": argv,
            "code": proc.returncode,
            "wall_ms": round(wall_ms, 2),
            "peak_kib": kib,
            "ok": bool(envelope and envelope.get("ok")) if envelope is not None else proc.returncode == 0,
            "envelope_ok": None if envelope is None else envelope.get("ok"),
            "error": None if envelope is None else envelope.get("error"),
            "stdout_bytes": len(out),
            "stderr_bytes": len(err),
            "events": len(events),
        }
        if expect_ok and (proc.returncode != 0 or not row["ok"]):
            row["error_detail"] = envelope.get("error") if envelope else err.decode("utf-8", "replace")[:2000]
            row["failed"] = True
        row["_stdout"] = out
        row["_stderr"] = err
        row["_envelope"] = envelope
        self.steps.append(row)
        if self.current is not None:
            self.current.append(row)
        return row


def parse_output(stdout, stderr):
    envelope = None
    events = []
    text = stdout.decode("utf-8", "replace")
    for line in text.splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(obj, dict):
            if obj.get("_tag") == "result" and isinstance(obj.get("envelope"), dict):
                envelope = obj["envelope"]
            elif "apiVersion" in obj and "ok" in obj:
                envelope = obj
            elif obj.get("_tag") == "event":
                events.append(obj)
    return envelope, events


def write_files(app_dir, files):
    for rel, body in files.items():
        path = Path(app_dir) / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(body)


def http_get(url, host_header=None):
    """One HTTP(S) request via host with explicit Host header and SNI."""
    from urllib.parse import urlsplit

    parts = urlsplit(url)
    scheme = parts.scheme
    host = parts.hostname
    port = parts.port or (443 if scheme == "https" else 80)
    path = parts.path or "/"
    if parts.query:
        path += "?" + parts.query
    sock = socket.create_connection(("127.0.0.1", port), timeout=20)
    if scheme == "https":
        ctx = ssl._create_unverified_context()
        sock = ctx.wrap_socket(sock, server_hostname=host_header or host)
    request = (
        f"GET {path} HTTP/1.1\r\nHost: {host_header or host}\r\n"
        "User-Agent: acceptance-lifecycle\r\nConnection: close\r\n\r\n"
    )
    sock.sendall(request.encode())
    chunks = []
    while True:
        data = sock.recv(65536)
        if not data:
            break
        chunks.append(data)
    sock.close()
    raw = b"".join(chunks)
    head, _, body = raw.partition(b"\r\n\r\n")
    status_line = head.split(b"\r\n", 1)[0].decode("latin1")
    status = int(status_line.split()[1]) if len(status_line.split()) > 1 else 0
    return {"url": url, "status": status, "body": body.decode("utf-8", "replace")}


def choose_http_route(info_envelope, app, recipe):
    services = info_envelope.get("result", {}).get("services", [])
    preferred = HTTP_SERVICE.get(recipe)
    routes = []
    for svc in services:
        for route in svc.get("routes", []):
            if route.get("state") != "inactive":
                routes.append((svc.get("service"), route))
    if preferred:
        for svc, route in routes:
            if svc == preferred:
                return svc, route
    for svc, route in routes:
        if route.get("url") and (route.get("state") in (None, "active", "assigned")):
            return svc, route
    if routes:
        return routes[0]
    die(f"no active route in info for {app}")


def volume_mounts(engine, container, app):
    data = engine.podman_json("inspect", container)
    mounts = data[0].get("Mounts", []) if data else []
    return [
        m for m in mounts
        if m.get("Type") == "volume"
        and (m.get("Name") or "").startswith(f"lando-{app}--")
        and m.get("RW", True)
    ]


def check_marker(runner, app_dir, service, path, token, step_name, inv_check):
    row = runner.run(app_dir, step_name, ["exec", "-s", service, "--", "sh", "-c", f"cat {shlex.quote(path)}"], expect_ok=False)
    out = row["_stdout"].decode("utf-8", "replace")
    ok = row["code"] == 0 and token in out
    return ok, row, out


def run_app(runner, engine, recipe, app, decoys, results):
    app_dir = engine.home / "apps" / app
    if app_dir.exists():
        die(f"app directory already exists: {app_dir}")
    app_dir.mkdir(parents=True)
    steps = []
    runner.current = steps

    def check_inventory(step, mode, before=None, expect_running=True, expected_services=None, running_services=None):
        inv = engine.inventory()
        problems = decoys_intact(inv, decoys)
        view = app_view(inv, app)
        if mode == "none":
            if view["containers"] or view["volumes"] or view["networks"]:
                problems.append(f"app resources exist: containers={len(view['containers'])} volumes={len(view['volumes'])} networks={list(view['networks'])}")
        elif mode == "running":
            if not view["containers"]:
                problems.append("no app containers")
            by_name = {n: row for row in view["containers"].values() for n in row["names"]}
            if expected_services:
                for svc in expected_services:
                    name = f"lando-{app}--{svc}"
                    if name not in by_name:
                        problems.append(f"missing container for service {svc}")
                    elif svc in (running_services if running_services is not None else expected_services) and by_name[name]["state"] != "running":
                        problems.append(f"service {svc} container state {by_name[name]['state']}")
            elif expect_running:
                for row in view["containers"].values():
                    if row["state"] != "running":
                        problems.append(f"container not running: {row['names']} {row['state']}")
            if not view["networks"]:
                problems.append("no app network")
            if not view["volumes"]:
                problems.append("no app volumes")
            if before is not None:
                if set(view["containers"]) != set(before["containers"]):
                    problems.append("app container set changed")
                if set(view["volumes"]) != set(before["volumes"]):
                    problems.append("app volumes changed")
                if set(view["networks"]) != set(before["networks"]):
                    problems.append("app networks changed")
        elif mode == "stopped":
            if not view["containers"]:
                problems.append("app containers removed on stop")
            for cid, row in view["containers"].items():
                if row["state"] in ("running", "restarting", "paused"):
                    problems.append(f"container still {row['state']}")
            if before is not None and set(view["containers"]) != set(before["containers"]):
                problems.append("container set changed on stop")
            if before is not None and set(view["volumes"]) != set(before["volumes"]):
                problems.append("volumes changed on stop")
        elif mode == "destroyed":
            if view["containers"] or view["volumes"] or view["networks"]:
                problems.append(f"app resources remain: containers={len(view['containers'])} volumes={list(view['volumes'])} networks={list(view['networks'])}")
        row = steps[-1]
        row["inventory"] = {"ok": not problems, "problems": problems, "counts": {
            "containers": len(view["containers"]), "networks": len(view["networks"]), "volumes": len(view["volumes"])}}
        if problems:
            die(f"{app} {step}: inventory check failed: {problems}")
        return inv, view

    try:
        # init
        r = runner.run(app_dir, "init", ["init", ".", "--recipe", recipe, "--name", app, "--yes", "--format=json"])
        write_files(app_dir, CONTENT[recipe])
        if not (app_dir / ".lando.yml").is_file():
            die(f"{app}: init did not write .lando.yml")
        check_inventory("init", "none")

        # start
        r = runner.run(app_dir, "start", ["start", "--format=json"], timeout=900)
        info = r["_envelope"] or {}
        # also query info for authoritative service list/routes
        r_info = runner.run(app_dir, "info", ["info", "--format=json"])
        info_env = r_info["_envelope"] or {}
        services = {s.get("service"): s for s in info_env.get("result", {}).get("services", [])}
        if not services:
            die(f"{app}: info returned no services")
        all_services = list(services.keys())
        running_services = [svc for svc, row in services.items() if row.get("status") == "running"]
        completed = [svc for svc, row in services.items() if row.get("status") != "running"]
        if not running_services:
            die(f"{app}: no service is running after start")
        for svc in completed:
            if services[svc].get("status") not in ("completed", "stopped"):
                die(f"{app}: service {svc} status {services[svc].get('status')} after start")
        inv, view = check_inventory("info", "running", expected_services=all_services, running_services=running_services)
        baseline = app_view(inv, app)

        # exec
        primary = next((s for s, row in services.items() if row.get("primary")), None)
        if primary is None:
            primary = "web" if "web" in services else running_services[0]
        r = runner.run(app_dir, "exec", ["exec", "-s", primary, "--", "sh", "-c", "echo acceptance-exec-ok"], expect_ok=False)
        if r["code"] != 0 or "acceptance-exec-ok" not in r["_stdout"].decode("utf-8", "replace"):
            die(f"{app}: exec failed: code={r['code']} out={r['_stdout'][:200]!r} err={r['_stderr'][:300]!r}")
        check_inventory("exec", "running", before=baseline, expected_services=all_services, running_services=running_services)

        # logs
        r = runner.run(app_dir, "logs", ["logs", "--format=json"])
        env = r["_envelope"] or {}
        lines = (env.get("result") or {}).get("lines")
        if not isinstance(lines, list):
            die(f"{app}: logs result has no lines list: {json.dumps(env)[:500]}")
        if not lines:
            die(f"{app}: logs returned no lines")
        check_inventory("logs", "running", before=baseline, expected_services=all_services, running_services=running_services)

        # HTTP request through the router
        svc, route = choose_http_route(info_env, app, recipe)
        url = route.get("url")
        if not url:
            die(f"{app}: route has no url: {route}")
        http_start = time.monotonic()
        http = http_get(url, host_header=route.get("host"))
        http_ms = (time.monotonic() - http_start) * 1000.0
        marker = HTTP_MARKER[recipe]
        if http["status"] < 200 or http["status"] >= 400:
            die(f"{app}: HTTP GET {url} returned {http['status']}")
        if marker and marker not in http["body"]:
            die(f"{app}: HTTP body missing {marker!r}: {http['body'][:300]!r}")
        r = {"name": "http", "wall_ms": round(http_ms, 2), "peak_kib": None, "code": 0, "ok": True,
             "url": url, "status": http["status"], "service": svc, "body_bytes": len(http["body"])}
        steps.append(r)
        runner.steps.append(r)
        check_inventory("http", "running", before=baseline, expected_services=all_services, running_services=running_services)
        results.setdefault(app, {})["http"] = r

        # Write retained-data marker into a named volume of the primary service
        marker_token = f"acceptance-retained-{app}-{os.getpid()}"
        marker_path = None
        for mount in volume_mounts(engine, f"lando-{app}--{primary}", app):
            dest = mount.get("Destination") or mount.get("Target")
            if dest == "/app" or dest.startswith("/app/"):
                continue
            candidate = f"{dest.rstrip('/')}/.acceptance-retained"
            row = runner.run(app_dir, "write-retained", ["exec", "-s", primary, "--", "sh", "-c", f"echo {marker_token} > {shlex.quote(candidate)} && cat {shlex.quote(candidate)}"], expect_ok=False)
            if row["code"] == 0 and marker_token in row["_stdout"].decode("utf-8", "replace"):
                marker_path = candidate
                break
        if marker_path is None:
            die(f"{app}: could not write retained data to any primary volume")
        results.setdefault(app, {})["retained_path"] = marker_path
        check_inventory("write-retained", "running", before=baseline, expected_services=all_services, running_services=running_services)

        # restart
        r = runner.run(app_dir, "restart", ["restart", "--format=json"])
        check_inventory("restart", "running", before=baseline, expected_services=all_services, running_services=running_services)
        ok, row, out = check_marker(runner, app_dir, primary, marker_path, marker_token, "after-restart-read", baseline)
        if not ok:
            die(f"{app}: retained marker lost after restart: {out[:200]!r}")

        # rebuild
        r = runner.run(app_dir, "rebuild", ["rebuild", "--yes", "--format=json"], timeout=1200)
        inv, view = check_inventory("rebuild", "running", expected_services=all_services, running_services=running_services)
        if baseline and set(view["containers"]) == set(baseline["containers"]):
            # rebuild may reuse containers when nothing changed; require at least same services
            pass
        if set(view["volumes"]) != set(baseline["volumes"]):
            die(f"{app}: rebuild changed app volume set")
        rebuilt = view
        ok, row, out = check_marker(runner, app_dir, primary, marker_path, marker_token, "after-rebuild-read", baseline)
        if not ok:
            die(f"{app}: retained marker lost after rebuild: {out[:200]!r}")

        # stop
        r = runner.run(app_dir, "stop", ["stop", "--format=json"])
        check_inventory("stop", "stopped", before=rebuilt)

        # start again, data retained
        r = runner.run(app_dir, "start-again", ["start", "--format=json"], timeout=900)
        inv, view = check_inventory("start-again", "running", before=rebuilt, expected_services=all_services, running_services=running_services)
        ok, row, out = check_marker(runner, app_dir, primary, marker_path, marker_token, "after-start-again-read", baseline)
        if not ok:
            die(f"{app}: retained marker lost after stop/start: {out[:200]!r}")

        # destroy
        r = runner.run(app_dir, "destroy", ["destroy", "--yes", "--volumes", "--format=json"], timeout=600)
        check_inventory("destroy", "destroyed")
        results.setdefault(app, {})["steps"] = steps
        results[app]["pass"] = True
        results[app]["primary"] = primary
        results[app]["services"] = all_services
        results[app]["completed_services"] = completed
        shutil.rmtree(app_dir)
    except SystemExit:
        results.setdefault(app, {})["steps"] = steps
        results[app]["pass"] = False
        raise
    finally:
        for row in steps:
            row.pop("_stdout", None)
            row.pop("_stderr", None)
            env = row.pop("_envelope", None)
            if row.get("failed") and env is not None:
                row["error"] = env.get("error")
    # strip private fields from any rows still on runner
    for row in steps:
        row.pop("_stdout", None)
        row.pop("_stderr", None)
        row.pop("_envelope", None)
    return steps


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", required=True, type=Path)
    parser.add_argument("--home", required=True, type=Path, help="disposable engine home from new-engine.sh")
    parser.add_argument("--recipes", default=",".join(DEFAULT_RECIPES))
    parser.add_argument("--out", type=Path, help="write JSON report here")
    parser.add_argument("--keep-decoys", action="store_true")
    parser.add_argument("--app-prefix", default="acc")
    args = parser.parse_args()

    recipes = [r.strip() for r in args.recipes.split(",") if r.strip()]
    engine = Engine(args.home)
    with tempfile.TemporaryDirectory(prefix="lifecycle-measure-") as work:
        measure = compile_measure(work)
        runner = Runner(args.binary, engine, measure)
        decoys = reset_decoys(engine)
        results = {}
        started = time.time()
        failed = None
        try:
            for recipe in recipes:
                app = f"{args.app_prefix}-{recipe}"
                print(f"== {recipe} ({app})", flush=True)
                try:
                    app_steps = run_app(runner, engine, recipe, app, decoys, results)
                except SystemExit as error:
                    failed = str(error)
                    results.setdefault(app, {})["pass"] = False
                    results[app]["error"] = failed
                    break
                elapsed = sum(s["wall_ms"] for s in app_steps) / 1000.0
                peak = max((s["peak_kib"] or 0) for s in app_steps)
                print(f"   pass: {len(app_steps)} measured steps, {elapsed:.1f}s CLI wall, peak {peak} KiB", flush=True)
        finally:
            if not args.keep_decoys:
                try:
                    remove_decoys(engine)
                except SystemExit:
                    pass
    report = {
        "binary": str(args.binary.resolve()),
        "engine_home": str(engine.home),
        "recipes": recipes,
        "measured": True,
        "wall_seconds_total": round(time.time() - started, 2),
        "apps": results,
        "steps": runner.steps,
    }
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps(report, indent=2) + "\n")
    print("\napp                 steps  wall_s   max_kib  result")
    for recipe in recipes:
        app = f"{args.app_prefix}-{recipe}"
        rows = results.get(app, {}).get("steps", [])
        wall = sum(s["wall_ms"] for s in rows) / 1000.0 if rows else 0
        peak = max((s["peak_kib"] or 0) for s in rows) if rows else 0
        print(f"{app:19} {len(rows):5}  {wall:7.2f}  {peak:8}  {'pass' if results.get(app, {}).get('pass') else 'FAIL'}")
    if failed:
        print(f"failure: {failed}")
    passed = all(results.get(f"{args.app_prefix}-{r}", {}).get("pass") for r in recipes)
    print(f"\nlifecycle: {'green' if passed else 'red'} ({len(recipes)} apps)")
    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
