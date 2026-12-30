"""Run the compiled Linux CLI against a disposable Unix peer."""
import argparse
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import threading
import time


def check(binary):
    with tempfile.TemporaryDirectory(prefix="ldoc-") as base:
        root = Path(base)
        work = root / "work"
        runtime = root / "runtime"
        work.mkdir()
        runtime.mkdir(mode=0o700)
        endpoint = runtime / "docker.sock"
        env = {
            "PATH": "/usr/bin:/bin",
            "XDG_RUNTIME_DIR": str(runtime),
            "LANDO_CONFIG__TELEMETRY__ENABLED": "false",
            "LANDO_PROVIDER": "podman",
            **{f"LANDO_USER_{key}_ROOT": str(root / key.lower()) for key in ("CONF", "DATA", "CACHE")},
            "LANDO_SYSTEM_PLUGIN_ROOT": str(root / "plugins"),
        }
        args = [binary, "doctor", "--provider=docker", "--format=json"]

        def invoke(settings=None):
            result = subprocess.run(args, cwd=work, env=env | (settings or {}),
                                    capture_output=True, text=True, timeout=7)
            assert result.stderr == "", result.stderr
            assert "synthetic-secret" not in result.stdout and base not in result.stdout
            return result.returncode, json.loads(result.stdout)

        def listen():
            endpoint.unlink(missing_ok=True)
            server = socket.socket(socket.AF_UNIX)
            server.bind(str(endpoint))
            endpoint.chmod(0o600)
            server.listen(1)
            return server

        def peer(body=None, replace=False):
            requests = []
            stopped = threading.Event()
            server = listen()

            def serve():
                server.settimeout(7)
                with server, server.accept()[0] as conn:
                    request = b""
                    conn.settimeout(2)
                    while b"\r\n\r\n" not in request:
                        part = conn.recv(4096)
                        if not part:
                            break
                        request += part
                    requests.append(request.split(b"\r\n", 1)[0])
                    if replace:
                        with listen():
                            pass
                    if body is None:
                        stopped.wait(7)
                    else:
                        conn.sendall(b"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: "
                                     + str(len(body)).encode() + b"\r\n\r\n" + body)

            thread = threading.Thread(target=serve)
            thread.start()
            before = time.monotonic()
            try:
                status, doc = invoke()
            finally:
                stopped.set()
                thread.join()
            assert requests == [b"GET /v1.43/info HTTP/1.1"], requests
            return status, doc, time.monotonic() - before

        status, doc, _ = peer(b'{"ID":"synthetic-secret","Name":"synthetic-secret"}')
        assert status == 0 and doc["result"]["runtimeState"] == "running", doc
        assert doc["result"]["selectionSource"] == "flag" and "identity" not in doc["result"]
        status, doc, _ = peer(b"not JSON")
        assert status == 1 and doc["result"]["readFailure"] == "InvalidInfo", doc
        status, doc, _ = peer(b"{}", replace=True)
        assert status == 2 and doc["error"]["_tag"] == "DoctorObservationUnavailable", doc
        status, doc, elapsed = peer()
        assert status == 2 and doc["error"]["_tag"] == "DoctorDeadlineExceeded", doc
        assert 4.5 < elapsed < 6.5, elapsed

        with listen() as server:
            for settings in ({"DOCKER_HOST": "unix:///synthetic-secret"},
                             {"LANDO_CONFIG__TELEMETRY__ENABLED": "true"}):
                status, doc = invoke(settings)
                assert status == 2 and doc["error"]["_tag"] == "DoctorObservationUnavailable"
            for layer in ("", ".base", ".dist", ".upstream", ".local", ".user"):
                for form in ("yml", "ts"):
                    marker = work / f".lando{layer}.{form}"
                    marker.write_text("provider: docker\n")
                    assert invoke()[0] == 2, marker.name
                    marker.unlink()
            stop = work / ".lando.stop"
            stop.symlink_to(work / "missing")
            assert invoke()[0] == 2
            stop.unlink()
            parent = root / ".lando.yml"
            parent.touch()
            assert invoke()[0] == 2
            stop.touch()
            overlay = work / ".lando.user.ts"
            overlay.touch()
            assert invoke()[0] == 2
            overlay.unlink()
            (root / "conf").mkdir()
            assert invoke()[0] == 2
            server.settimeout(0.1)
            try:
                server.accept()
            except TimeoutError:
                pass
            else:
                raise AssertionError("Rejected observation reached the socket")
        (root / "conf").rmdir()
        assert peer(b"{}")[0] == 0  # Regular stop excludes the parent's app.
        print("PASS ready, malformed reply, endpoint replacement, deadline, stop boundary and 18 zero-connect refusals")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("binary", type=Path)
    check(str(parser.parse_args().binary.resolve(strict=True)))
