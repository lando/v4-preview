"""Run app:info via the compiled root CLI with synthetic state and peers."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, str(Path(__file__).resolve().parent / "acceptance/upstream-ts"))
from check import HERE, run


def check(binary):
    case = next(case for case in json.loads((HERE / "cases.json").read_text())
                if case["id"] == "engine-info")
    expected = json.loads((HERE / "expected.json").read_text())[case["id"]]
    actual = run(binary, case | {"may_write": []})
    assert actual["status"] == expected["status"] == 1 and actual["stderr"] == ""
    want, got = (json.loads(row["stdout"]) for row in (expected, actual))
    assert want["command"] == got["command"] == "app:info"
    assert want["ok"] == got["ok"] is False and "result" not in got
    for key in ("_tag", "providerId", "operation"):
        assert got["error"][key] == want["error"][key]
    assert "<FIXTURE_ROOT>" not in actual["stdout"] and "cause" not in got["error"]
    print("Captured Podman case matched command, status, tag, provider and operation; private diagnostics omitted")

    with tempfile.TemporaryDirectory(prefix="nainfo-") as tmp, socket.socket(socket.AF_UNIX) as peer:
        root = Path(tmp)
        app, runtime = root / "app", root / "runtime"
        app.mkdir()
        runtime.mkdir(mode=0o700)
        manifest = app / ".lando.yml"
        original = case["landofile"]
        manifest.write_text(original)
        sock = runtime / "docker.sock"
        peer.bind(str(sock))
        sock.chmod(0o600)
        peer.listen(8)
        env = {
            "PATH": "/usr/bin:/bin", "HOME": str(root),
            "XDG_RUNTIME_DIR": str(runtime), "LANDO_PROVIDER": "docker",
            "LANDO_CONFIG__TELEMETRY__ENABLED": "false",
            **{f"LANDO_USER_{key}_ROOT": str(root / key.lower()) for key in ("CONF", "DATA", "CACHE")},
            "LANDO_SYSTEM_PLUGIN_ROOT": str(root / "plugins"),
        }

        def state():
            return {str(p.relative_to(root)): (p.lstat().st_mode, p.lstat().st_ino,
                    p.read_bytes() if p.is_file() and not p.is_symlink() else None)
                    for p in root.rglob("*")}

        def invoke(status, *, extra=None, args=("app:info", "--format=json")):
            before = state()
            result = subprocess.run([binary, *args], cwd=app, env=env | (extra or {}),
                                    capture_output=True, timeout=7)
            assert result.returncode == status and result.stderr == b"", result
            assert state() == before
            assert b"SyntheticPrivateValue" not in result.stdout and str(root).encode() not in result.stdout
            assert b"sk-canary" not in result.stdout
            assert b"a" * 64 not in result.stdout
            doc = json.loads(result.stdout)
            assert doc["ok"] == (status == 0)
            assert ("result" in doc) == (status == 0)
            return doc["result"] if status == 0 else doc["error"]

        engine = {"ID": "SyntheticPrivateValue"}
        row = {"Id": "a" * 64, "Names": ["/SyntheticPrivateValue"], "State": "running",
               "Labels": {"dev.lando.app": "oracle", "dev.lando.app-root": str(app),
                          "dev.lando.service": "web", "dev.lando.data-root": str(root / "data")}}
        info = "/v1.43/info"
        listing = "/v1.43/containers/json?all=true&filters=%7B%22label%22%3A%5B%22dev.lando.app%3Doracle%22%5D%7D"
        peer.settimeout(3)

        def observe(status, steps):
            def serve():
                for target, body in steps:
                    with peer.accept()[0] as conn:
                        conn.settimeout(2)
                        request = b""
                        while b"\r\n\r\n" not in request:
                            part = conn.recv(4096)
                            assert part, request
                            request += part
                        assert request.split(b"\r\n", 1)[0] == f"GET {target} HTTP/1.1".encode(), request
                        raw = json.dumps(body).encode()
                        conn.sendall(b"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: "
                                     + str(len(raw)).encode() + b"\r\n\r\n" + raw)

            with ThreadPoolExecutor(max_workers=1) as jobs:
                done = jobs.submit(serve)
                answer = invoke(status)
                done.result()
                return answer

        (root / "data").mkdir(mode=0o700)
        expected_rows = {"providerId": "docker", "observationSource": "selected-endpoint",
                         "services": [{"service": "web", "status": "running"}]}
        assert observe(0, [(info, engine), (listing, [row]), (info, engine)]) == expected_rows
        assert observe(0, [(info, engine), (listing, []), (info, engine)]) == expected_rows | {"services": []}
        assert observe(1, [(info, engine), (listing, [row]), (info, {"ID": "Different"})])["_tag"] == "ProviderUnavailableError"
        for key in ("dev.lando.app-root", "dev.lando.data-root"):
            foreign = row | {"Labels": row["Labels"] | {key: "/foreign"}}
            assert observe(1, [(info, engine), (listing, [foreign])])["_tag"] == "ProviderUnavailableError"
        print("Observed one service and a scoped empty result; refused changed engine, foreign app and foreign data root")
        def silent_peer():
            with peer.accept()[0] as conn:
                conn.settimeout(6.5)
                assert conn.recv(4096).startswith(b"GET /v1.43/info ")
                assert conn.recv(1) == b""

        with ThreadPoolExecutor(max_workers=1) as jobs:
            done = jobs.submit(silent_peer)
            start = time.monotonic()
            assert invoke(1)["_tag"] == "ProviderUnavailableError"
            assert 4.5 < time.monotonic() - start < 6.5
            done.result()
        print("Silent peer was closed within the outer budget")
        for body in (
            original.replace("name: oracle", "name: sk-canary"),
            original.replace("type: node:22", 'type: node:22\n    environment: {VALUE: "{{ env.SyntheticPrivateValue }}"}'),
            original.replace("type: node:22", "type: node:22\n    environment: {VALUE: '${secret:SyntheticPrivateValue}'}"),
            original.replace("type: node:22", "type: node:22\n    volumes: ['../SyntheticPrivateValue:/data:ro']"),
            original + "provider: SyntheticPrivateValue\n",
        ):
            manifest.write_text(body)
            assert invoke(2)["_tag"] == "NativeUnsupportedError"
        manifest.write_text(original)
        invoke(2, extra={"LANDO_SECRET_SYNTHETIC": "SyntheticPrivateValue"})
        invoke(2, extra={"LANDO_PROVIDER": "SyntheticPrivateValue"})
        invoke(2, args=("app:info", "--format=json", "--trust-project"))
        (root / "data/plugins").mkdir()
        invoke(2)
        (root / "data/plugins").rmdir()
        runtime.chmod(0o755)
        assert "No admitted Docker endpoint" in invoke(1)["message"]
        runtime.chmod(0o700)
        sock.rename(runtime / "other.sock")
        sock.symlink_to(runtime / "other.sock")
        assert "No admitted Docker endpoint" in invoke(1)["message"]
        peer.settimeout(0.1)
        try:
            peer.accept()
        except TimeoutError:
            pass
        else:
            raise AssertionError("Rejected app admission connected")
        print("Two endpoint refusals and nine denied inputs made zero connects; all fixture trees preserved")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("binary", type=Path)
    check(str(parser.parse_args().binary.resolve(strict=True)))
