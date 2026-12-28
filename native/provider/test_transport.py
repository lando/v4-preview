"""Drive the release executable against a single-use synthetic Unix HTTP peer."""
import json
import os
import socket
import subprocess
import sys
import tempfile
import unittest
from contextlib import contextmanager
from pathlib import Path

PROBE = sys.argv.pop(1)
LIST = "/containers/json?all=true&filters=%7B%22label%22%3A%5B%22dev.lando.app%22%5D%7D"


@contextmanager
def fixture(*args, cancel=False):
    with tempfile.TemporaryDirectory() as directory, socket.socket(socket.AF_UNIX) as server:
        path = str(Path(directory) / "engine.sock")
        server.bind(path)
        server.listen()
        server.settimeout(3)
        backend, *operation = args
        cmd = [PROBE] + (["--cancel-stdin"] if cancel else []) + [backend, path, *operation]
        with subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as p:
            try:
                conn, _ = server.accept()
                with conn:
                    conn.settimeout(3)
                    head = b""
                    while b"\r\n\r\n" not in head:
                        part = conn.recv(4096)
                        if not part or len(head) > 16384:
                            raise AssertionError("incomplete request")
                        head += part
                    yield conn, p, head.split(b"\r\n")[0]
            finally:
                if p.poll() is None:
                    p.kill()


class Transport(unittest.TestCase):
    def response(self, args, route, body, code=200, exit_code=0):
        with fixture(*args) as (conn, proc, request):
            self.assertEqual(request, f"GET {route} HTTP/1.1".encode())
            conn.sendall(f"HTTP/1.1 {code} Test\r\nTransfer-Encoding: chunked\r\n\r\n".encode())
            try:
                step = 3 if len(body) < 2048 else 65536
                for i in range(0, len(body), step):
                    part = body[i:i + step]
                    conn.sendall(f"{len(part):x}\r\n".encode() + part + b"\r\n")
                conn.sendall(b"0\r\n\r\n")
            except (BrokenPipeError, ConnectionResetError):
                if len(body) <= 4194304:
                    raise
            out, err = proc.communicate(timeout=3)
            self.assertEqual(proc.returncode, exit_code, (out, err))
            self.assertEqual(out if exit_code else err, b"")
            self.assertNotIn(b"PRIVATE", out + err)
            return json.loads(err if exit_code else out)

    def test_info(self):
        for backend in ("podman", "lando"):
            self.assertEqual(self.response([backend, "info"], "/v6.0.0/libpod/info",
                             b'{"version":{"Version":"6.0"},"host":"PRIVATE"}'),
                             {"providerId": backend, "version": "6.0"})
        for body, version in [(b"", ""), (b'{"ServerVersion":"28.1"}', "28.1")]:
            self.assertEqual(self.response(["docker", "info"], "/v1.43/info", body),
                             {"providerId": "docker", "version": version})

    def test_fixture_lifecycle(self):
        labels = {"dev.lando.app": "demo", "dev.lando.service": "db",
                  "dev.lando.parked": "true", "other": "PRIVATE"}
        row = {"Id": "c1", "Labels": labels, "Names": ["/database"]}
        for phase in ("created", "running", "paused", "running", "exited", "removed"):
            row["State"] = phase
            data = [] if phase == "removed" else [row]
            actual = self.response(["podman", "list"], "/v6.0.0" + LIST, json.dumps(data).encode())
            expected = dict(providerId="podman", app="demo", service="db", containerId="c1",
                            nativeName="database", status=phase, publications={"status": "unknown"}, labels={})
            if phase == "running":
                expected["parked"] = True
            self.assertEqual(actual, [expected] if data else [])

    def test_app_scope(self):
        app = 'a +"&/é'
        route = LIST.replace("lando.app", "lando.app%3Da+%2B%5C%22%26%2F%C3%A9")
        data = [{"Id": x, "Labels": {"dev.lando.app": x, "dev.lando.service": "db"}} for x in (app, "other")]
        rows = self.response(["docker", "list", app], "/v1.43" + route, json.dumps(data, ensure_ascii=False).encode())
        self.assertEqual([r["app"] for r in rows], [app])

    def test_errors(self):
        for status, body, tag, message in [
            (500, b'{"message":"PRIVATE"}', "ProviderUnavailableError", "provider-docker list failed with HTTP 500."),
            (302, b"", "ProviderUnavailableError", "provider-docker list failed with HTTP 302."),
            (200, b"[]\xff", "ProviderInternalError", "provider-docker API returned invalid JSON."),
            (200, b"[", "ProviderInternalError", "provider-docker API returned invalid JSON."),
            (200, b'[{"Id":2}]', "ProviderInternalError", "Container engine returned an invalid container list."),
            (200, b"x" * 4194305, "ProviderInternalError", "Engine response exceeded 4 MiB."),
        ]:
            failure = self.response(["docker", "list"], "/v1.43" + LIST, body, status, 1)
            self.assertEqual((failure["_tag"], failure["message"]), (tag, message))
        failure = self.response(["podman", "info"], "/v6.0.0/libpod/info", b"", 200, 1)
        self.assertEqual(failure["_tag"], "ProviderCapabilityError")

    def test_cancel(self):
        for head in (b"", b"HTTP/1.1 200 OK\r\nContent-Length: 99\r\n\r\n["):
            with fixture("docker", "list", cancel=True) as (conn, proc, _):
                conn.sendall(head)
                proc.stdin.write(b"x")
                proc.stdin.flush()
                try:
                    self.assertEqual(conn.recv(1), b"")
                except ConnectionResetError:
                    # Cancelling before curl consumes the partial response can reset the peer.
                    pass
                out, err = proc.communicate(timeout=2)
                self.assertEqual((proc.returncode, out, json.loads(err)["_tag"]), (130, b"", "Cancelled"))

    def test_timeout(self):
        with fixture("docker", "info") as (_, proc, _):
            out, err = proc.communicate(timeout=8)
            self.assertEqual((proc.returncode, out, json.loads(err)["message"]), (1, b"", "Engine request timed out."))

    def test_pre_cancel_and_rejected_arguments(self):
        with tempfile.TemporaryDirectory() as directory, socket.socket(socket.AF_UNIX) as server:
            path = str(Path(directory) / "engine.sock")
            server.bind(path)
            server.listen()
            for args, code in [(["--cancel-stdin", "docker", path, "info"], 130),
                               (["docker", path, "start"], 2), (["podman", "tcp://localhost", "info"], 2),
                               (["other", path, "list"], 2)]:
                p = subprocess.run([PROBE, *args], input=b"", capture_output=True, timeout=2)
                self.assertEqual((p.returncode, p.stdout), (code, b""))
            server.setblocking(False)
            with self.assertRaises(BlockingIOError):
                server.accept()

    def test_invalid_cancel_descriptor(self):
        with tempfile.TemporaryDirectory() as directory:
            path = str(Path(directory) / "engine.sock")
            p = subprocess.run([PROBE, "--cancel-stdin", "docker", path, "info"],
                               preexec_fn=lambda: os.close(0), stdin=subprocess.PIPE,
                               capture_output=True, timeout=2)
            self.assertEqual((p.returncode, p.stdout), (1, b""))
            error = json.loads(p.stderr)
            self.assertEqual(error["_tag"], "ProviderInternalError")
            self.assertEqual(error["message"], "Cannot monitor the cancellation descriptor.")

    def test_encoded_target_limit(self):
        prefix = "/v1.43" + LIST.replace("lando.app", "lando.app%3D")
        room = 8191 - len("http://localhost") - len(prefix)
        app = "x" * room
        route = prefix.replace("%3D", "%3D" + app)
        self.assertEqual(self.response(["docker", "list", app], route, b"[]"), [])
        with tempfile.TemporaryDirectory() as directory, socket.socket(socket.AF_UNIX) as server:
            path = str(Path(directory) / "engine.sock")
            server.bind(path)
            server.listen()
            for name in (app + "x", "PRIVATE" + "é" * (room // 6)):
                p = subprocess.run([PROBE, "docker", path, "list", name], capture_output=True, timeout=2)
                self.assertEqual((p.returncode, p.stdout), (1, b""))
                self.assertNotIn(b"PRIVATE", p.stderr)
                error = json.loads(p.stderr)
                self.assertEqual(error["_tag"], "ProviderInternalError")
                self.assertEqual(error["message"], "Invalid or oversized engine socket path or request target.")
            server.setblocking(False)
            with self.assertRaises(BlockingIOError):
                server.accept()

    def test_truncation(self):
        with fixture("docker", "list") as (conn, proc, _):
            conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 99\r\n\r\n[]")
            conn.shutdown(socket.SHUT_WR)
            out, err = proc.communicate(timeout=2)
            self.assertEqual((proc.returncode, out, json.loads(err)["_tag"]), (1, b"", "ProviderUnavailableError"))


if __name__ == "__main__":
    unittest.main()
