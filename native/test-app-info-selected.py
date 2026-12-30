"""Compare the admitted native projection with a compiled upstream app:info CLI."""
import argparse
import http.server
import json
from pathlib import Path
import socketserver
import subprocess
import tempfile
import threading


def invoke(binary, kind, provider, state, *, args=(), inspect_state=None, fault=None,
           status=0, stock_writer=None):
    with tempfile.TemporaryDirectory(prefix="info-compare-") as tmp:
        root = Path(tmp)
        app, data, runtime = (root / name for name in ("app", "data", "runtime"))
        for path in (app, runtime, runtime / "podman", root / "home", root / "tmp"):
            path.mkdir(mode=0o700)
        (root / ".lando.stop").touch()
        if fault in {"data-present", "stock-record"}:
            data.mkdir(mode=0o700)
        authored = b"name: oracle\nservices:\n  web:\n    type: node:22\n  worker:\n    type: node:22\n"
        if fault == "mixed-app":
            authored = authored.replace(b"worker:\n    type: node:22", b"worker:\n    type: redis:7")
        elif fault == "stock-record":
            authored = authored.split(b"  worker:")[0]
        (app / ".lando.yml").write_bytes(authored)
        if fault == "stock-record":
            subprocess.run([stock_writer, str(app), str(data), "oracle", "web"], env={}, check=True, timeout=12)
        path = runtime / ("podman/podman.sock" if provider == "podman" else "docker.sock")
        trace = []
        labels = {"dev.lando.app": "oracle", "dev.lando.app-root": str(app),
                  "dev.lando.data-root": str(data), "dev.lando.service": "web",
                  "dev.lando.provider": provider}
        row = {"Id": "a" * 64, "State": state, "Names": ["/lando-oracle--web"], "Labels": labels}
        if fault == "wrong-list-name":
            row["Names"] = ["/lando-foreign--web"]
        second = {"Id": "c" * 64, "State": "paused", "Names": ["/lando-oracle--worker"],
                  "Labels": {**labels, "dev.lando.service": "worker"}}
        info_calls = 0
        info = {"ID": "EngineCanary", "ServerVersion": "28.1.2", "OSType": "linux",
                "Architecture": "x86_64", "OperatingSystem": "Synthetic", "NCPU": 2, "MemTotal": 2147483648,
                "SecurityOptions": ["name=rootless"]}
        podman = {"version": {"Version": "6.1.2", "APIVersion": "6.1.2"},
                  "host": {"hostname": "EngineCanary", "arch": "amd64", "os": "linux",
                           "security": {"rootless": True}},
                  "store": {"graphRoot": "/synthetic/graph", "runRoot": "/synthetic/run"}}

        if fault != "no-manager":
            podman["host"]["cgroupManager"] = "cgroupfs" if fault == "cgroupfs" else "systemd"

        class Peer(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                nonlocal info_calls
                trace.append(self.path)
                route = self.path.split("?")[0]
                code = 200
                if route.endswith("/libpod/info"):
                    info_calls += 1
                    value = podman
                    if info_calls > 1 and fault == "engine-change":
                        value = {**podman, "store": {**podman["store"], "graphRoot": "/synthetic/replaced"}}
                    elif info_calls > 1 and fault == "scheduling-change":
                        value = {**podman, "host": {**podman["host"], "cgroupManager": "cgroupfs"}}
                elif route.endswith("/info"):
                    info_calls += 1
                    value = info if fault != "engine-change" or info_calls == 1 else {
                        **info, "ID": "ReplacedEngineCanary"}
                elif route.endswith("/containers/json"):
                    value = [row] if state is not None else []
                    if fault == "two-present":
                        value = [second, row]
                elif route.endswith("/volumes"):
                    value = {"Volumes": [], "Warnings": []}
                elif route.endswith("/version"):
                    value = {"ApiVersion": "1.44", "MinAPIVersion": "1.41", "Version": "28.1.2",
                             "Os": "linux", "Arch": "amd64"}
                elif state is not None and route.endswith(
                    ("/containers/lando-oracle--web/json", f"/containers/{row['Id']}/json")
                ) and fault != "inspect-missing":
                    if fault == "inspect-partial":
                        code = 206
                    observation = inspect_state if inspect_state is not None else {
                        "Running": state in {"running", "paused", "restarting"},
                        "Paused": state == "paused", "Restarting": state == "restarting",
                        "Dead": state == "dead", "Status": state}
                    inspect_labels = {**labels, "dev.lando.parked": "true"} if args else labels
                    if fault == "inspect-foreign":
                        inspect_labels = {**inspect_labels, "dev.lando.app-root": "/foreign"}
                    value = {"Id": "b" * 64 if fault == "inspect-id" else row["Id"],
                             "Name": "/bad-canary" if fault == "inspect-name" else "/lando-oracle--web",
                             "Config": {"Labels": inspect_labels, "Env": ["TOKEN=inspect-env-canary"]},
                             "State": observation,
                             "NetworkSettings": {"Ports": {}}, "Mounts": []}
                elif fault == "two-present" and route.endswith(
                    ("/containers/lando-oracle--worker/json", f"/containers/{second['Id']}/json")
                ):
                    value = {"Id": second["Id"], "Name": second["Names"][0],
                             "Config": {"Labels": second["Labels"]}, "State": {"Status": "paused"},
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
                result = subprocess.run([binary, "app:info", "--format=json", *args], cwd=app, env=env,
                                        capture_output=True, timeout=12)
            finally:
                server.shutdown()
                worker.join()
        if kind == "native":
            assert snapshot() == before
            assert (app / ".lando.yml").read_bytes() == authored
            output = result.stdout + result.stderr
            for canary in (b"EngineCanary", b"a" * 64, b"b" * 64, b"c" * 64, b"bad-canary",
                           str(root).encode(), b"opaque-status-canary", b"inspect-env-canary", b"health-output-canary"):
                assert canary not in output, result
        assert result.returncode == status and not result.stderr, result
        envelope = json.loads(result.stdout)
        return (envelope if status else envelope["result"]), trace


def native_trace(provider, *, inspect=False, inspect_second=False, recheck=True):
    prefix = "/v1.43" if provider == "docker" else "/v6.0.0"
    query = "/containers/json?all=true&filters=%7B%22label%22%3A%5B%22dev.lando.app%3Doracle%22%5D%7D"
    endpoint = "/info" if provider == "docker" else "/libpod/info"
    routes = [endpoint, query]
    if inspect:
        routes.append(f"/containers/{'a' * 64}/json")
    if inspect_second:
        routes.append(f"/containers/{'c' * 64}/json")
    if recheck:
        routes.append(endpoint)
    return [prefix + route for route in routes]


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
            result, actual = invoke(native, "native", provider, state)
            assert actual == native_trace(provider), actual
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


def check_selected(native, reference):
    compared = ("app", "service", "api", "type", "provider", "primary", "status",
                "health", "parked", "exitCode", "oomKilled")
    cases = (
        ({"Status": "running", "Health": {"Status": "healthy", "Log": [{"Output": "health-output-canary"}]}}, "running",
         {"health": {"state": "healthy"}, "parked": True}),
        ({"Status": "exited", "Running": True, "ExitCode": 17, "OOMKilled": True}, "stopped",
         {"exitCode": 17, "oomKilled": True}),
        ({"Status": "dead", "ExitCode": 0, "OOMKilled": True}, "stopped", {}),
        ({"Status": "", "Paused": True, "Running": True}, "paused", {}),
        ({"Status": "opaque-status-canary", "Running": True}, "unknown", {}),
    )
    joins = controls = 0
    for provider in ("docker", "podman"):
        for state, status, extra in cases:
            selection = ("--service", "worker", "-s", "web", "--service", "worker")
            truth, upstream = invoke(reference, "ts", provider, "created", args=selection,
                                     inspect_state=state)
            result, trace = invoke(native, "native", provider, "created", args=selection,
                                   inspect_state=state)
            assert [row["service"] for row in truth["services"]] == ["web", "worker"]
            assert [row["service"] for row in result["services"]] == ["web", "worker"]
            assert result["observationSource"] == "selected-endpoint"
            assert trace == native_trace(provider, inspect=True), trace
            assert {url.rsplit("/", 2)[1] for url in upstream if "/containers/lando-oracle--" in url} == {
                "lando-oracle--web", "lando-oracle--worker"}
            web, worker = result["services"]
            assert {key: web.get(key) for key in compared} == {
                key: truth["services"][0].get(key) for key in compared}, (provider, state, web)
            assert web["runtimeObserved"] and web["status"] == status
            assert all(web[key] == value for key, value in extra.items()), web
            assert truth["services"][1]["status"] == "stopped"
            assert worker["status"] == "unknown" and not worker["runtimeObserved"]
            joins += 1

        selection = ("-s", "worker", "--service=web", "-s", "web")
        truth, _ = invoke(reference, "ts", provider, "running", args=selection, fault="two-present")
        result, trace = invoke(native, "native", provider, "running", args=selection, fault="two-present")
        assert trace == native_trace(provider, inspect=True, inspect_second=True), trace
        assert [{key: row.get(key) for key in compared} for row in result["services"]] == [
            {key: row.get(key) for key in compared} for row in truth["services"]]
        assert [row["status"] for row in result["services"]] == ["running", "paused"]
        joins += 1

        selection = ("-s", "web")
        result, trace = invoke(native, "native", provider, "running", args=selection, fault="inspect-missing")
        assert trace == native_trace(provider, inspect=True), trace
        only, = result["services"]
        assert only["service"] == "web" and only["status"] == "unknown"
        assert not only["runtimeObserved"] and "parked" not in only
        controls += 1
        for fault in ("wrong-list-name", "inspect-id", "inspect-name", "inspect-foreign", "inspect-partial", "engine-change"):
            error, trace = invoke(native, "native", provider, "running", args=selection,
                                  fault=fault, status=1)
            assert not error["ok"] and "result" not in error, error
            assert trace == native_trace(provider, inspect=fault != "wrong-list-name",
                                         recheck=fault == "engine-change"), trace
            controls += 1
        for invalid in ("bogus", "../../secret", "token-canary"):
            error, trace = invoke(native, "native", provider, "running", args=("-s", "web", "-s", invalid), status=2)
            assert not error["ok"] and not trace, (error, trace)
            assert error["error"]["_tag"] == "NativeUnsupportedError", error
            assert invalid not in json.dumps(error), error
            controls += 1
        error, trace = invoke(native, "native", provider, "running", args=selection,
                              fault="data-present", status=2)
        assert not error["ok"] and not trace, (error, trace)
        controls += 1
    for manager in ("no-manager", "cgroupfs"):
        state = {"Status": "running", "Health": {"Status": "healthy"}}
        truth, _ = invoke(reference, "ts", "podman", "running", args=("-s", "web"),
                          inspect_state=state, fault=manager)
        result, trace = invoke(native, "native", "podman", "running", args=("-s", "web"),
                               inspect_state=state, fault=manager)
        assert trace == native_trace("podman", inspect=True), trace
        assert truth["services"][0]["health"] == result["services"][0]["health"] == {"state": "unknown"}
        joins += 1
    result, trace = invoke(native, "native", "podman", "running", args=("-s", "web"),
                           inspect_state=state, fault="scheduling-change")
    assert trace == native_trace("podman", inspect=True), trace
    assert result["services"][0]["health"] == {"state": "unknown"}
    controls += 1
    print(f"{joins} compiled selected-service comparisons and {controls} native controls.")


def check_composed_admission(native, stock_writer):
    for provider in ("docker", "podman"):
        error, trace = invoke(native, "native", provider, "running", args=("-s", "web"),
                              fault="mixed-app", status=2)
        assert error["error"]["_tag"] == "NativeUnsupportedError" and not trace, (error, trace)
    if stock_writer:
        error, trace = invoke(native, "native", "podman", "running", args=("-s", "web"),
                              fault="stock-record", status=2, stock_writer=stock_writer)
        assert error["error"]["_tag"] == "NativeUnsupportedError" and not trace, (error, trace)
    print("Mixed selected requests refused without a connection on either provider."
          + (" An authentic receipt-backed selected request also refused." if stock_writer else ""))


def check_bounds(native):
    codes = (0, 137, 9007199254740991, 9007199254740992, -9007199254740992, 1.25, "137")
    for provider in ("docker", "podman"):
        error, trace = invoke(native, "native", provider, "running", args=("-s", "web") * 257, status=2)
        assert error["error"]["_tag"] == "NativeUnsupportedError" and not trace, (error, trace)
        for code in codes:
            result, trace = invoke(native, "native", provider, "running", args=("-s", "web"),
                                   inspect_state={"Status": "exited", "ExitCode": code})
            only, = result["services"]
            assert only["status"] == "stopped", only
            if type(code) is int and abs(code) <= 9007199254740991:
                assert only["exitCode"] == code, only
            else:
                assert "exitCode" not in only, only
            assert trace == native_trace(provider, inspect=True), trace
    print("16 compiled controls covered selector bounds and safe exit-code projection.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("native", type=Path)
    parser.add_argument("reference", type=Path)
    parser.add_argument("--stock-writer", type=Path)
    args = parser.parse_args()
    native = str(args.native.resolve(strict=True))
    reference = str(args.reference.resolve(strict=True))
    check(native, reference)
    check_selected(native, reference)
    check_bounds(native)
    check_composed_admission(native, str(args.stock_writer.resolve(strict=True)) if args.stock_writer else None)
