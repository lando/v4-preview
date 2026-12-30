"""Compiled app:info with canonical private Podman and decoy Docker sockets."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import socket
import subprocess
import tempfile
import time


def check(binary):
    with tempfile.TemporaryDirectory(prefix="podinfo-") as tmp, socket.socket(socket.AF_UNIX) as peer, socket.socket(socket.AF_UNIX) as decoy:
        root = Path(tmp)
        app, runtime, data = (root / name for name in ("app", "runtime", "data"))
        for directory in (app, runtime, data):
            directory.mkdir(mode=0o700)
        source = app / ".lando.yml"
        authored = b"name: oracle\nservices:\n  web:\n    type: node:22\n"
        source.write_bytes(authored)
        directory = runtime / "podman"
        directory.mkdir(mode=0o700)
        endpoint = directory / "podman.sock"
        peer.bind(str(endpoint))
        endpoint.chmod(0o600)
        peer.listen(4)
        peer.settimeout(3)
        other = runtime / "docker.sock"
        decoy.bind(str(other))
        other.chmod(0o600)
        decoy.listen(1)
        env = {
            "PATH": "/usr/bin:/bin", "HOME": str(root),
            "XDG_RUNTIME_DIR": str(runtime), "LANDO_PROVIDER": "podman",
            "LANDO_CONFIG__TELEMETRY__ENABLED": "false",
            **{f"LANDO_USER_{k}_ROOT": str(root / k.lower()) for k in ("CONF", "DATA", "CACHE")},
            "LANDO_SYSTEM_PLUGIN_ROOT": str(root / "plugins"),
        }

        def snapshot():
            return {str(p.relative_to(root)): (p.lstat().st_mode, p.lstat().st_ino,
                    p.read_bytes() if p.is_file() and not p.is_symlink() else None)
                    for p in root.rglob("*")}

        def invoke(status, extra=None):
            before = snapshot()
            result = subprocess.run([binary, "app:info", "--format=json"], cwd=app, env=env | (extra or {}),
                                    capture_output=True, timeout=7)
            assert result.returncode == status and result.stderr == b"", result
            assert snapshot() == before
            for forbidden in (b"PrivateCanary", b"a" * 64, str(root).encode()):
                assert forbidden not in result.stdout
            doc = json.loads(result.stdout)
            assert doc["ok"] == (status == 0)
            return doc["result"] if status == 0 else doc["error"]

        info = "/v6.0.0/libpod/info"
        listing = "/v6.0.0/containers/json?all=true&filters=%7B%22label%22%3A%5B%22dev.lando.app%3Doracle%22%5D%7D"
        host = {"version": {"Version": "6.1.2"}, "host": {"hostname": "PrivateCanary", "security": {"rootless": True}},
                "store": {"graphRoot": "/owned/PrivateCanary"}}
        row = {"Id": "a" * 64, "State": "running", "Names": ["/PrivateCanary"],
               "Labels": {"dev.lando.app": "oracle", "dev.lando.app-root": str(app),
                          "dev.lando.data-root": str(data), "dev.lando.service": "web"}}

        def observe(status, steps):
            def serve():
                for target, code, body in steps:
                    with peer.accept()[0] as conn:
                        conn.settimeout(2)
                        request = b""
                        while b"\r\n\r\n" not in request:
                            part = conn.recv(4096)
                            assert part, request
                            request += part
                        assert request.split(b"\r\n", 1)[0] == f"GET {target} HTTP/1.1".encode(), request
                        raw = json.dumps(body).encode()
                        conn.sendall(f"HTTP/1.1 {code} Status\r\nConnection: close\r\nContent-Length: {len(raw)}\r\n\r\n".encode() + raw)
            with ThreadPoolExecutor(max_workers=1) as pool:
                done = pool.submit(serve)
                answer = invoke(status)
                done.result()
                return answer

        for rows, visible in (([row], [{"service": "web", "status": "running"}]), ([], [])):
            got = observe(0, [(info, 200, host), (listing, 200, rows), (info, 200, host)])
            assert got == {"providerId": "podman", "observationSource": "selected-endpoint", "services": visible}
        changed = host | {"store": {"graphRoot": "/owned/other"}}
        assert observe(1, [(info, 200, host), (listing, 200, [row]), (info, 200, changed)])["_tag"] == "ProviderUnavailableError"
        assert observe(1, [(info, 206, host)])["_tag"] == "ProviderUnavailableError"
        assert observe(1, [(info, 200, host), (listing, 206, [row])])["_tag"] == "ProviderUnavailableError"
        foreign = row | {"Labels": row["Labels"] | {"dev.lando.data-root": "/foreign"}}
        assert observe(1, [(info, 200, host), (listing, 200, [foreign])])["_tag"] == "ProviderUnavailableError"
        def silent():
            with peer.accept()[0] as conn:
                conn.settimeout(6.5)
                assert conn.recv(4096).startswith(f"GET {info} ".encode())
                assert conn.recv(1) == b""

        with ThreadPoolExecutor(max_workers=1) as pool:
            done = pool.submit(silent)
            started = time.monotonic()
            assert invoke(1)["_tag"] == "ProviderUnavailableError"
            assert 4.5 < time.monotonic() - started < 6.5
            done.result()
        print("Silent Podman peer closed within the root deadline")
        for override in ("DOCKER_HOST", "LANDO_TEST_PODMAN_SOCKET", "LANDO_TEST_DOCKER_SOCKET"):
            assert invoke(1, {override: "PrivateCanary"})["_tag"] == "ProviderUnavailableError"
        source.write_bytes(authored + b"provider: PrivateCanary\n")
        assert invoke(2)["_tag"] == "NativeUnsupportedError"
        source.write_bytes(authored)
        directory.chmod(0o770)
        assert invoke(1)["_tag"] == "ProviderUnavailableError"
        directory.chmod(0o700)
        directory.rename(runtime / "previous")
        directory.symlink_to(runtime / "previous", target_is_directory=True)
        assert invoke(1)["_tag"] == "ProviderUnavailableError"
        directory.unlink()
        assert invoke(1)["_tag"] == "ProviderUnavailableError"
        for listener in (peer, decoy):
            listener.settimeout(0.1)
            try:
                listener.accept()
            except TimeoutError:
                pass
            else:
                raise AssertionError("Rejected or cross-provider invocation connected")
        print("Podman service and empty observations; weak tuple change, HTTP 206 and foreign data refused; override/symlink denials and Docker decoy made zero connects")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("binary", type=Path)
    check(str(parser.parse_args().binary.resolve(strict=True)))
