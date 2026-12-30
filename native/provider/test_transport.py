"""Drive the release executable against a single-use synthetic Unix HTTP peer."""
import hashlib
import json
import os
import secrets
import socket
import subprocess
import sys
import tempfile
import unittest
from contextlib import contextmanager
from pathlib import Path

PROBE = str(Path(sys.argv.pop(1)).resolve())
ORACLE = None
if sys.argv[1:2] == ["--oracle"]:
    ORACLE = str(Path(sys.argv[2]).resolve())
    del sys.argv[1:3]
LIST = "/containers/json?all=true&filters=%7B%22label%22%3A%5B%22dev.lando.app%22%5D%7D"


@contextmanager
def peer(*args, cancel=False):
    with tempfile.TemporaryDirectory() as directory, socket.socket(socket.AF_UNIX) as server:
        path = str(Path(directory) / "engine.sock")
        server.bind(path)
        server.listen()
        server.settimeout(3)
        backend, *operation = args
        cmd = [PROBE] + (["--cancel-stdin"] if cancel else []) + [backend, path, *operation]
        with subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as p:
            try:
                yield server, p
            finally:
                if p.poll() is None:
                    p.kill()


@contextmanager
def request(server):
    conn, _ = server.accept()
    with conn:
        conn.settimeout(3)
        head = b""
        while b"\r\n\r\n" not in head:
            part = conn.recv(4096)
            if not part or len(head) > 16384:
                raise AssertionError("incomplete request")
            head += part
        yield conn, head.split(b"\r\n")[0]


@contextmanager
def fixture(*args, cancel=False):
    with peer(*args, cancel=cancel) as (server, proc), request(server) as (conn, line):
        yield conn, proc, line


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

    def sequence(self, args, steps, code=0, cancel=False):
        with peer(*args, cancel=cancel) as (server, proc):
            for route, status, headers, body in steps:
                with request(server) as (conn, line):
                    self.assertEqual(line, f"GET {route} HTTP/1.1".encode())
                    if status is None:
                        proc.stdin.write(b"x")
                        proc.stdin.flush()
                        self.assertEqual(conn.recv(1), b"")
                        continue
                    conn.sendall(f"HTTP/1.1 {status} Test\r\n{headers}Content-Length: {len(body)}\r\n\r\n".encode() + body)
            out, err = proc.communicate(timeout=2)
            self.assertEqual(proc.returncode, code, (out, err))
            self.assertEqual(out if code else err, b"")
            self.assertNotIn(b"PRIVATE", out + err)
            server.setblocking(False)
            with self.assertRaises(BlockingIOError):
                server.accept()
            return json.loads(err if code else out)

    def test_negotiation(self):
        rejected = b'{"message":"client version 1.43 is too old. Minimum supported API version is 1.44"}'
        for headers, body in [
            ("", rejected),
            ("Min-API-Version: 1.44\r\nApi-Version: 1.50\r\n", rejected.replace(b"1.44", b"1.45")),
            ("", b'{"MinAPIVersion":"v1.44","message":"client version 1.43 is too old"}'),
        ]:
            actual = self.sequence(["docker", "info"], [
                ("/v1.43/info", 400, headers, body),
                ("/v1.44/info", 200, "", b'{"ServerVersion":"29.1.0"}'),
            ])
            self.assertEqual(actual, {"providerId": "docker", "version": "29.1.0"})
        first = ("/v1.43" + LIST, 400, "", rejected)
        again = ("/v1.44" + LIST, 400, "", rejected)
        self.assertIn("HTTP 400", self.sequence(["docker", "list"], [first, again], 1)["message"])
        cancel = ("/v1.44" + LIST, None, "", b"")
        self.assertEqual(self.sequence(["docker", "list"], [first, cancel], 130, True)["_tag"], "Cancelled")

    def test_no_retry(self):
        for headers, body, expected in [
            ("", b"Minimum supported API version is 1.45", "Cannot negotiate"),
            ("API-Version: 1.42\r\n", b"Minimum supported API version is 1.44", "Cannot negotiate"),
            ("Min-API-Version: PRIVATE\r\n", b"Minimum supported API version is 1.44", "Cannot negotiate"),
            ("Min-API-Version: 1.44\r\n", b"unrelated error PRIVATE", "HTTP 400"),
            ("", b"client version 1.43 is too new", "HTTP 400"),
        ]:
            error = self.sequence(["docker", "info"], [("/v1.43/info", 400, headers, body)], 1)
            self.assertEqual(error["_tag"], "ProviderUnavailableError")
            self.assertIn(expected, error["message"])

    def test_capabilities(self):
        data = b'{"ServerVersion":"28.1.0","Architecture":"amd64","SecurityOptions":["name=rootless"],"Name":"PRIVATE"}'
        facts = self.response(["docker", "capabilities"], "/v1.43/info", data)
        self.assertEqual(facts, dict(providerId="docker", engineVersion="28.1.0", architecture="amd64", rootless=True))
        data = b'{"ServerVersion":"PRIVATE","Architecture":"PRIVATE"}'
        self.assertEqual(self.response(["docker", "capabilities"], "/v1.43/info", data), {"providerId": "docker"})
        self.assertEqual(self.response(["docker", "info"], "/v1.43/info", data)["version"], "")

    def test_inspect(self):
        cid = "abcd" * 16
        args = ["podman", "inspect", "demo", cid]
        labels = {"dev.lando.app": "demo", "dev.lando.service": "db", "other": "PRIVATE"}
        route = "/v6.0.0" + LIST.replace("lando.app", "lando.app%3Ddemo")
        listed = (route, 200, "", json.dumps([dict(Id=cid, Labels=labels)]).encode())
        path = "/v6.0.0/containers/" + cid + "/json"
        state = dict(Running=True, Health=dict(Status="healthy", Log=[dict(Output="PRIVATE")]))
        doc = dict(Id=cid, Config=dict(Labels=labels, Env=["PRIVATE"]), State=state)
        inspected = (path, 200, "", json.dumps(doc).encode())
        self.assertEqual(self.sequence(args, [listed, inspected]),
                         dict(providerId="podman", app="demo", service="db", containerId=cid, status="running", health="healthy"))
        for status, body, expected in [(404, b"PRIVATE", "not found"), (200, b"{", "invalid inspection"),
                                       (200, json.dumps(dict(doc, Id="b" * 64)).encode(), "identity changed")]:
            self.assertIn(expected, self.sequence(args, [listed, (path, status, "", body)], 1)["message"])
        self.assertIn("not found", self.sequence(args, [(route, 200, "", b"[]")], 1)["message"])
        self.sequence(args[:-1] + ["../PRIVATE"], [], 1)

    def test_explicit_provider_doctor(self):
        facts = self.sequence(["docker", "doctor"], [
            ("/v1.43/info", 200, "", b'{"ID":"PRIVATE-a","Name":"PRIVATE-host"}'),
        ])
        self.assertEqual(facts["selectionSource"], "flag")
        self.assertEqual(facts["findingCompletion"], {"ok": True, "exitCode": 0})
        self.assertTrue(facts["runtime"]["running"])
        self.assertEqual(facts["identity"], {
            "source": "DockerId",
            "fingerprint": hashlib.sha256(b'["docker","PRIVATE-a"]').hexdigest(),
        })
        with tempfile.TemporaryDirectory() as directory:
            result = subprocess.run([PROBE, "docker", str(Path(directory) / "PRIVATE.sock"), "doctor"],
                                    env={}, capture_output=True, timeout=3)
            self.assertEqual((result.returncode, result.stderr), (1, b""))
            self.assertNotIn(b"PRIVATE", result.stdout)
            self.assertEqual(json.loads(result.stdout)["readFailure"], "SocketMissing")
        self.sequence(["docker", "doctor"], [("/v1.43/info", None, "", b"")], 130, True)

    def test_docker_guarded_inspect(self):
        cid = "abcd" * 16
        expected = hashlib.sha256(b'["docker","PRIVATE-a"]').hexdigest()
        args = ["docker", "inspect-bound", "demo", cid, expected]
        labels = {"dev.lando.app": "demo", "dev.lando.service": "web"}
        good = ("/v1.43/info", 200, "", b'{"ID":"PRIVATE-a","Name":"PRIVATE-alias"}')
        listed = ("/v1.43" + LIST.replace("lando.app", "lando.app%3Ddemo"),
                  200, "", json.dumps([{"Id": cid, "Labels": labels}]).encode())
        inspected = ("/v1.43/containers/" + cid + "/json", 200, "",
                     json.dumps({"Id": cid, "Config": {"Labels": labels, "Env": ["PRIVATE"]},
                                 "State": {"Running": True}}).encode())
        renamed = ("/v1.43/info", 200, "", b'{"ID":"PRIVATE-a","Name":"PRIVATE-renamed"}')
        observed = self.sequence(args, [good, listed, inspected, renamed])
        self.assertEqual(observed["status"], "running")
        for body in [b'{}', b'{"ID":"PRIVATE-b"}', b'{"ID":"PRIVATE-a","ID":"PRIVATE-a"}',
                     b'{"BuildahVersion":null,"ID":"PRIVATE-a","Name":"PRIVATE","DockerRootDir":"/PRIVATE"}']:
            changed = ("/v1.43/info", 200, "", body)
            for steps in [[changed], [good, listed, inspected, changed]]:
                with self.subTest(body=body, count=len(steps)):
                    self.assertIn("could not be verified", self.sequence(args, steps, 1)["message"])
        self.sequence(args[:-1] + ["../PRIVATE"], [], 1)
        with peer("podman", *args[1:]) as (server, proc):
            out, err = proc.communicate(timeout=2)
            self.assertEqual((proc.returncode, out), (2, b""))
            self.assertTrue(err.startswith(b"Usage:"))
            server.setblocking(False)
            with self.assertRaises(BlockingIOError):
                server.accept()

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

    def connection_failure(self, path, expected, remediation="unreachable"):
        result = subprocess.run([PROBE, "docker", path, "info"], env={}, timeout=3, capture_output=True)
        self.assertEqual((result.returncode, result.stdout), (1, b""))
        self.assertNotIn(b"PRIVATE", result.stderr)
        error = json.loads(result.stderr)
        self.assertEqual(error["_tag"], "ProviderUnavailableError")
        self.assertEqual(error["message"], expected)
        self.assertEqual(error["remediation"], "Check whether this account has access to the engine socket."
                         if remediation == "access" else "Check the engine and its Unix socket.")
        if ORACLE:
            ref = subprocess.run([ORACLE, path.name], cwd=path.parent, env={}, timeout=4,
                                 capture_output=True, check=True)
            self.assertEqual(ref.stderr, b"")
            self.assertEqual(json.loads(ref.stdout), {"tag": error["_tag"], "remediation": remediation})

    def test_missing_then_refused(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / f"PRIVATE-{secrets.token_hex(8)}.sock"
            self.connection_failure(path, "Engine socket path was not found.")
            with socket.socket(socket.AF_UNIX) as server:
                server.bind(str(path))
            self.connection_failure(path, "Engine socket connection was refused.")

    @unittest.skipUnless(sys.platform == "linux" and os.geteuid() != 0, "requires unprivileged Linux socket modes")
    def test_access_denied(self):
        with tempfile.TemporaryDirectory() as directory, socket.socket(socket.AF_UNIX) as server:
            path = Path(directory) / f"PRIVATE-{secrets.token_hex(8)}.sock"
            # Create only this private fixture without write access. Never chmod an existing endpoint.
            previous = os.umask(0o777)
            try:
                server.bind(str(path))
            finally:
                os.umask(previous)
            self.connection_failure(path, "Access to the engine socket was denied.", "access")

    def test_http_denial_is_not_socket_access(self):
        for status in (403, 404):
            error = self.response(["docker", "info"], "/v1.43/info", b"PRIVATE", status, 1)
            self.assertEqual(error["message"], f"Docker info failed with HTTP {status}.")

    def test_wire_status_cannot_forge_connection_failure(self):
        with fixture("docker", "info") as (conn, proc, _):
            conn.sendall(b"HTTP/1.1 006 PRIVATE\r\nContent-Length: 0\r\n\r\n")
            conn.shutdown(socket.SHUT_WR)
            out, err = proc.communicate(timeout=2)
            self.assertEqual((proc.returncode, out, json.loads(err)["message"]), (1, b"", "Engine request failed."))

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
            self.assertEqual((proc.returncode, out, json.loads(err)["message"]), (1, b"", "Engine request failed."))


if __name__ == "__main__":
    unittest.main()
