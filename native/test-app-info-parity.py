"""Compare the admitted native projection with a compiled upstream app:info CLI."""
import argparse
import http.server
import json
from pathlib import Path
import socketserver
import subprocess
import tempfile
import threading


def invoke(binary, kind, provider, state):
    with tempfile.TemporaryDirectory(prefix="info-compare-") as tmp:
        root = Path(tmp)
        app, data, runtime = (root / name for name in ("app", "data", "runtime"))
        for path in (app, runtime, runtime / "podman", root / "home", root / "tmp"):
            path.mkdir(mode=0o700)
        (root / ".lando.stop").touch()
        authored = b"name: oracle\nservices:\n  web:\n    type: node:22\n  worker:\n    type: node:22\n"
        (app / ".lando.yml").write_bytes(authored)
        path = runtime / ("podman/podman.sock" if provider == "podman" else "docker.sock")
        trace = []
        labels = {"dev.lando.app": "oracle", "dev.lando.app-root": str(app),
                  "dev.lando.data-root": str(data), "dev.lando.service": "web"}
        row = {"Id": "a" * 64, "State": state, "Names": ["/lando-oracle--web"], "Labels": labels}
        info = {"ID": "EngineCanary", "ServerVersion": "28.1.2", "OSType": "linux",
                "Architecture": "x86_64", "OperatingSystem": "Synthetic", "NCPU": 2, "MemTotal": 2147483648,
                "SecurityOptions": ["name=rootless"]}
        podman = {"version": {"Version": "6.1.2", "APIVersion": "6.1.2"},
                  "host": {"hostname": "EngineCanary", "arch": "amd64", "os": "linux",
                           "security": {"rootless": True}},
                  "store": {"graphRoot": "/synthetic/graph", "runRoot": "/synthetic/run"}}

        class Peer(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                trace.append(self.path)
                route = self.path.split("?")[0]
                code = 200
                if route.endswith("/libpod/info"):
                    value = podman
                elif route.endswith("/info"):
                    value = info
                elif route.endswith("/containers/json"):
                    value = [row] if state is not None else []
                elif route.endswith("/volumes"):
                    value = {"Volumes": [], "Warnings": []}
                elif route.endswith("/version"):
                    value = {"ApiVersion": "1.44", "MinAPIVersion": "1.41", "Version": "28.1.2",
                             "Os": "linux", "Arch": "amd64"}
                elif state is not None and route.endswith("/containers/lando-oracle--web/json"):
                    value = {"Id": row["Id"], "Config": {"Labels": labels},
                             "State": {"Running": state in {"running", "paused", "restarting"},
                                       "Paused": state == "paused", "Restarting": state == "restarting",
                                       "Dead": state == "dead", "Status": state},
                             "NetworkSettings": {"Ports": {}}, "Mounts": []}
                elif route.endswith("/_ping"):
                    value = "OK"
                else:
                    value, code = None, 404
                raw = json.dumps(value).encode()
                self.send_response(code)
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        env = {"PATH": "/usr/bin:/bin", "HOME": str(root / "home"), "TMPDIR": str(root / "tmp"),
               "LANG": "C.UTF-8", "CI": "1", "NO_COLOR": "1", "GIT_CEILING_DIRECTORIES": str(root),
               "LANDO_PROVIDER": provider, "LANDO_CONFIG__TELEMETRY__ENABLED": "false",
               **{f"LANDO_USER_{key}_ROOT": str(root / key.lower()) for key in ("CACHE", "DATA", "CONF")},
               "LANDO_SYSTEM_PLUGIN_ROOT": str(root / "plugins")}
        if kind == "ts":
            env |= {"LANDO_TEST_PODMAN_SOCKET": str(path), "LANDO_TEST_DOCKER_SOCKET": "unix://" + str(path),
                    "DOCKER_HOST": "unix://" + str(path)}
        else:
            env["XDG_RUNTIME_DIR"] = str(runtime)
        def snapshot():
            return {str(p.relative_to(root)): (p.lstat().st_mode, p.lstat().st_ino,
                    p.read_bytes() if p.is_file() else None) for p in root.rglob("*")}

        with socketserver.UnixStreamServer(str(path), Peer) as server:
            path.chmod(0o600)
            before = snapshot()
            worker = threading.Thread(target=server.serve_forever)
            worker.start()
            try:
                result = subprocess.run([binary, "app:info", "--format=json"], cwd=app, env=env,
                                        capture_output=True, timeout=12)
            finally:
                server.shutdown()
                worker.join()
        assert result.returncode == 0 and not result.stderr, result
        value = json.loads(result.stdout)["result"]
        if kind == "native":
            prefix = "/v1.43" if provider == "docker" else "/v6.0.0"
            query = "/containers/json?all=true&filters=%7B%22label%22%3A%5B%22dev.lando.app%3Doracle%22%5D%7D"
            endpoint = "/info" if provider == "docker" else "/libpod/info"
            assert trace == [prefix + endpoint, prefix + query, prefix + endpoint], trace
            assert snapshot() == before
            assert (app / ".lando.yml").read_bytes() == authored
            assert b"EngineCanary" not in result.stdout and b"a" * 64 not in result.stdout
            assert str(root).encode() not in result.stdout
            assert b"opaque-status-canary" not in result.stdout
        return value, trace


def check(native, reference):
    fields = ("app", "service", "api", "type", "provider", "primary")
    # Native uses the filtered list; TypeScript also inspects the canonical name.
    # Each fixture supplies the same status in both responses.
    cases = (
        (None, "stopped", "unknown"),
        ("running", "running", "running"),
        ("created", "stopped", "stopped"),
        ("exited", "stopped", "stopped"),
        ("paused", "paused", "paused"),
        ("restarting", "restarting", "restarting"),
        ("dead", "stopped", "stopped"),
        ("removing", "stopped", "stopped"),
        ("opaque-status-canary", "unknown", "unknown"),
    )
    for provider in ("docker", "podman"):
        for state, ts_status, native_status in cases:
            truth, trace = invoke(reference, "ts", provider, state)
            result, _ = invoke(native, "native", provider, state)
            assert truth["app"] == result["app"] == "oracle"
            assert result["observationSource"] == "selected-endpoint"
            a = [{k: row[k] for k in fields} for row in truth["services"]]
            b = [{k: row[k] for k in fields} for row in result["services"]]
            assert [row["service"] for row in a] == ["web", "worker"]
            assert a == b
            for name in ("web", "worker"):
                assert any(url.endswith(f"/containers/lando-oracle--{name}/json") for url in trace)
            for upstream, row in zip(truth["services"], result["services"], strict=True):
                listed = state is not None and row["service"] == "web"
                assert row["runtimeObserved"] == listed
                assert upstream["status"] == (ts_status if listed else "stopped"), (provider, state, upstream["status"])
                assert row["status"] == (native_status if listed else "unknown"), (provider, state, row["status"])
                assert not {"connections", "routes", "mounts", "fileSync"} & row.keys()
            assert not {"fileSync", "hostProxy", "appliedStateIssue"} & result.keys()
    print(f"{2 * len(cases)} compiled Docker/Podman pairs verified app and service metadata and status mappings.")
    print("Unlisted services stayed unknown; TypeScript inspected them and reported stopped. Native wrote no fixture files.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("native", type=Path)
    parser.add_argument("reference", type=Path)
    args = parser.parse_args()
    check(str(args.native.resolve(strict=True)), str(args.reference.resolve(strict=True)))
