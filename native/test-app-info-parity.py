"""Compare the admitted native projection with a compiled upstream app:info CLI."""
import argparse
import http.server
import json
import os
from pathlib import Path
import socketserver
import subprocess
import tempfile
import threading


NODE_APP = {"web": "node:22", "worker": "node:22"}
MIXED_APP = {"database": "postgres:17", "web": "node:22", "cache": "redis:7"}
METADATA_FIELDS = ("app", "service", "api", "type", "provider", "primary")
DATABASE_APP = {"database": "postgres:17"}
NO_WEB_APP = {"cache": "redis:7", "database": "postgres:17"}


def invoke(binary, kind, provider, state, services, *, existing_data=False, producer=None, control=None):
    with tempfile.TemporaryDirectory(prefix="info-compare-") as tmp:
        root = Path(tmp)
        app, data, runtime = (root / name for name in ("app", "data", "runtime"))
        for path in (app, runtime, runtime / "podman", root / "home", root / "tmp"):
            path.mkdir(mode=0o700)
        if existing_data:
            data.mkdir(mode=0o700)
        (root / ".lando.stop").touch()
        authored = ("name: oracle\nservices:\n" + "".join(
            f"  {name}:\n    type: {selector}\n" for name, selector in services.items()
        )).encode()
        listed_service = next(iter(services)) if "web" not in services else "web"
        (app / ".lando.yml").write_bytes(authored)
        receipt = data / "plugin-state/@lando/provider-podman/applied-plans.json"
        if producer:
            assert provider == "podman" and existing_data and services == {"web": "node:22"}
            if control in {"record-absent", "empty", "split-parent"}:
                receipt.parent.mkdir(mode=0o700, parents=True)
                if control != "record-absent":
                    receipt.write_text('{"version":28,"data":{}}')
                    receipt.chmod(0o600)
            else:
                owner = app
                if control == "foreign":
                    owner = root / "foreign"
                    owner.mkdir(mode=0o700)
                    (owner / ".lando.yml").write_bytes(authored)
                args = [producer, owner, data, "oracle", "web", "22"]
                if control in {"placed", "other-endpoint", "lock-entry", "bad-router"}:
                    args.append(control)
                written = subprocess.run(args, cwd=owner, env={}, capture_output=True, timeout=30)
                assert (written.returncode, written.stdout, written.stderr) == (0, os.fsencode(receipt) + b"\n", b""), written
                if control in {"shadow", "package"}:
                    (app / ("node_modules" if control == "shadow" else "package.json")).touch()
        path = runtime / ("podman/podman.sock" if provider == "podman" else "docker.sock")
        trace = []
        connections = []

        class Server(socketserver.UnixStreamServer):
            def get_request(self):
                request = super().get_request()
                connections.append(request[1])
                return request
        labels = {"dev.lando.app": "oracle", "dev.lando.app-root": str(app),
                  "dev.lando.data-root": str(data), "dev.lando.service": listed_service}
        row = {"Id": "a" * 64, "State": state, "Names": [f"/lando-oracle--{listed_service}"], "Labels": labels}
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
                if control == "replace" and len(trace) == 1:
                    alternate = receipt.with_suffix(".replacement")
                    alternate.write_bytes(receipt.read_bytes())
                    alternate.chmod(0o600)
                    alternate.replace(receipt)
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
                elif state is not None and route.endswith(f"/containers/lando-oracle--{listed_service}/json"):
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
        if control == "split-parent":
            other_parent = root / "different"
            other_parent.mkdir(mode=0o700)
            (other_parent / ".lando.stop").touch()
            data.rename(other_parent / "data")
            for key in ("CONF", "CACHE", "DATA"):
                env[f"LANDO_USER_{key}_ROOT"] = str(other_parent / key.lower())
            env["LANDO_SYSTEM_PLUGIN_ROOT"] = str(other_parent / "plugins")
        def snapshot():
            return {str(p.relative_to(root)): (p.lstat().st_mode, p.lstat().st_ino,
                    p.read_bytes() if p.is_file() else None) for p in root.rglob("*")}

        with Server(str(path), Peer) as server:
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
        if control in {"placed", "other-endpoint", "foreign", "lock-entry", "bad-router", "shadow", "package", "split-parent", "replace"}:
            assert result.returncode == 2 and not result.stderr, (control, result)
            assert json.loads(result.stdout)["error"]["_tag"] == "NativeUnsupportedError"
            assert os.fsencode(root) not in result.stdout
            assert b"oracle" not in result.stdout and b"EngineCanary" not in result.stdout
            if control == "replace":
                assert len(trace) == 3 and snapshot()[str(receipt.relative_to(root))][2] == before[str(receipt.relative_to(root))][2]
            else:
                assert not connections and not trace and snapshot() == before
            return None, trace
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


def check_projection_keys(result, provider):
    assert result.keys() == {"app", "providerId", "observationSource", "services"}
    assert result["providerId"] == provider
    assert result["observationSource"] == "selected-endpoint"
    for row in result["services"]:
        assert row.keys() == {*METADATA_FIELDS, "status", "runtimeObserved"}


def check_fallback(native, provider):
    controls = (
        ({"web": "node:22", "database": "postgres:18"}, False),
        ({"web": "node:22", "database": "postgres:17:17"}, False),
        (MIXED_APP, True),
    )
    for services, existing_data in controls:
        for state in (None, "running"):
            result, _ = invoke(native, "native", provider, state, services, existing_data=existing_data)
            rows = [] if state is None else [{"service": "web", "status": "running"}]
            assert result == {"providerId": provider, "observationSource": "selected-endpoint", "services": rows}


def check(native, reference):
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
    projects = (
        (NODE_APP, "web", cases),
        (MIXED_APP, "web", cases[:2]),
        (DATABASE_APP, "database", cases[:2]),
        (NO_WEB_APP, None, cases[:2]),
    )
    pair_count = 0
    for provider in ("docker", "podman"):
        for services, primary, states in projects:
            for state, ts_status, native_status in states:
                truth, trace = invoke(reference, "ts", provider, state, services)
                result, _ = invoke(native, "native", provider, state, services)
                assert truth["app"] == result["app"] == "oracle"
                check_projection_keys(result, provider)
                a = [{k: row[k] for k in METADATA_FIELDS} for row in truth["services"]]
                b = [{k: row[k] for k in METADATA_FIELDS} for row in result["services"]]
                assert [row["service"] for row in a] == list(services)
                assert [row["service"] for row in a if row["primary"]] == ([primary] if primary else [])
                assert a == b
                listed_service = "web" if "web" in services else next(iter(services))
                for name in services:
                    assert any(url.endswith(f"/containers/lando-oracle--{name}/json") for url in trace)
                for upstream, row in zip(truth["services"], result["services"], strict=True):
                    listed = state is not None and row["service"] == listed_service
                    assert row["runtimeObserved"] == listed
                    assert upstream["status"] == (ts_status if listed else "stopped"), (provider, state, upstream["status"])
                    assert row["status"] == (native_status if listed else "unknown"), (provider, state, row["status"])
                pair_count += 1
        check_fallback(native, provider)
    print(f"{pair_count} compiled Docker/Podman pairs verified app and service metadata and status mappings.")
    print("Twelve existing-data or unverified-selector controls retained the narrower observation.")
    print("Unlisted services stayed unknown; TypeScript inspected them and reported stopped. Native wrote no fixture files.")


def check_stock(native, reference, producer):
    project = {"web": "node:22"}
    for state in (None, "running", "exited"):
        truth, _ = invoke(reference, "ts", "podman", state, project, existing_data=True, producer=producer)
        result, _ = invoke(native, "native", "podman", state, project, existing_data=True, producer=producer)
        assert truth["app"] == result["app"] == "oracle"
        check_projection_keys(result, "podman")
        (upstream,), (row,) = truth["services"], result["services"]
        assert {key: upstream[key] for key in METADATA_FIELDS} == {key: row[key] for key in METADATA_FIELDS}
        assert row["runtimeObserved"] == (state is not None)
        assert upstream["status"] == ("running" if state == "running" else "stopped")
        assert row["status"] == (upstream["status"] if state is not None else "unknown")
    for control in ("record-absent", "empty"):
        result, _ = invoke(native, "native", "podman", None, project, existing_data=True,
                           producer=producer, control=control)
        assert result == {"providerId": "podman", "observationSource": "selected-endpoint", "services": []}
    controls = ("placed", "other-endpoint", "foreign", "lock-entry", "bad-router", "shadow", "package", "split-parent", "replace")
    for control in controls:
        invoke(native, "native", "podman", None, project, existing_data=True, producer=producer, control=control)
    print("Three authentic stock v28 read comparisons, two legacy empty/absent controls, eight zero-connect refusals and one in-flight replacement refusal.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("native", type=Path)
    parser.add_argument("reference", type=Path)
    parser.add_argument("--stock-writer", type=Path)
    args = parser.parse_args()
    native, reference = (str(path.resolve(strict=True)) for path in (args.native, args.reference))
    check(native, reference)
    if args.stock_writer:
        check_stock(native, reference, str(args.stock_writer.resolve(strict=True)))
