"""Compare compiled doctor readers using only private, single-test Unix peers."""
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import time
import unittest

CALLER, ORACLE = (str(Path(sys.argv.pop(1)).resolve()) for _ in range(2))
REFERENCE = json.loads(subprocess.check_output([ORACLE], env={}, timeout=10))
INFO = "/v1.43/info"
DATA = {
    "ID": "PRIVATE-id", "Name": "PRIVATE-hostname", "DockerRootDir": "/PRIVATE-graph",
    "Credentials": "PRIVATE-credential", "ServerVersion": "29.1.0",
}


@contextmanager
def fixture():
    directory = Path("/tmp") / f"PRIVATE-doctorread-{secrets.token_hex(8)}"
    directory.mkdir(mode=0o700)
    path = directory / f"PRIVATE-{secrets.token_hex(8)}.sock"
    try:
        yield path
    finally:
        path.unlink(missing_ok=True)
        directory.rmdir()


@contextmanager
def request(server, route):
    conn, _ = server.accept()
    with conn:
        conn.settimeout(3)
        head = b""
        while b"\r\n\r\n" not in head:
            part = conn.recv(4096)
            if not part or len(head) + len(part) > 16384:
                raise AssertionError("Incomplete or oversized synthetic request")
            head += part
        if head.split(b"\r\n", 1)[0] != f"GET {route} HTTP/1.1".encode():
            raise AssertionError("Unexpected synthetic request method or target")
        yield conn


class DoctorRead(unittest.TestCase):
    def result(self, proc, code=0):
        out, err = proc.communicate(timeout=9)
        self.assertEqual(proc.returncode, code, (out, err))
        self.assertEqual(out if code else err, b"")
        self.assertNotIn(b"PRIVATE", out + err)
        return None if code == 2 else json.loads(err if code else out)

    def call(self, path, scenario, code=0):
        with subprocess.Popen([CALLER, scenario, str(path)], env={}, cwd=path.parent,
                              stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE) as proc:
            try:
                return self.result(proc, code)
            finally:
                if proc.poll() is None:
                    proc.kill()

    def wire(self, steps, scenario="read", code=0, first_delay=0):
        with fixture() as path, socket.socket(socket.AF_UNIX) as server:
            server.bind(str(path))
            server.listen()
            server.settimeout(3)
            with subprocess.Popen([CALLER, scenario, str(path)], env={}, cwd=path.parent,
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE) as proc:
                try:
                    for index, (route, status, body) in enumerate(steps):
                        with request(server, route) as conn:
                            if status is None and scenario in ("cancel", "budget-cancel"):
                                proc.stdin.write(b"x")
                                proc.stdin.flush()
                            if status is None:
                                observation = self.result(proc, code)
                            else:
                                if index == 0 and first_delay:
                                    time.sleep(first_delay)
                                if status == "raw":
                                    conn.sendall(body)
                                else:
                                    try:
                                        conn.sendall(f"HTTP/1.1 {status} Fixture\r\nContent-Length: {len(body)}\r\n"
                                                     "Connection: close\r\n\r\n".encode() + body)
                                    except (BrokenPipeError, ConnectionResetError):
                                        if len(body) <= 4 * 1024 * 1024:
                                            raise
                    if not steps or steps[-1][1] is not None:
                        observation = self.result(proc, code)
                    server.setblocking(False)
                    with self.assertRaises(BlockingIOError):
                        server.accept()
                    return observation
                finally:
                    if proc.poll() is None:
                        proc.kill()

    def compare_reference(self, actual, case):
        expected = REFERENCE[case]
        self.assertEqual(actual["findingSummary"], expected["summary"])
        self.assertEqual(actual["findingCompletion"], expected["completion"])
        self.assertEqual(actual["requiresTimeoutSelfCheck"], case == "deadline")
        state = {"missing": "missing", "ready": "running", "failed": "unknown",
                 "deadline": "unknown", "idle": "idle"}
        self.assertEqual(actual["runtimeState"], state[case])
        for field in ("id", "section", "name", "status", "severity"):
            self.assertEqual(actual["check"][field], expected["check"][field])
        for field in ("platform", "runtimeStatus", "statusProbe", "failure"):
            self.assertEqual(actual["check"]["context"].get(field), expected["check"]["context"].get(field))
        if case == "missing":
            self.assertFalse(actual["statusKnown"])
            self.assertNotIn("runtime", actual)
        else:
            self.assertEqual(actual["statusKnown"], expected["statusKnown"])
            self.assertEqual(actual["runtime"]["running"], expected["runtime"]["running"])
        if case == "missing":
            self.assertEqual(actual["check"]["solutions"], expected["check"]["solutions"])
        if case in ("ready", "deadline", "idle"):
            self.assertEqual(actual["runtime"], expected["runtime"])
            self.assertEqual(actual["runtimeMessage"], expected["runtimeMessage"])
            self.assertEqual(actual["check"]["solutions"], expected["check"]["solutions"])

    def test_compiled_five_case_reference(self):
        for case, steps in {
            "missing": [], "idle": [], "deadline": [],
            "ready": [(INFO, 200, json.dumps(DATA).encode())],
            "failed": [(INFO, 503, b"PRIVATE-adversarial HTTP message")],
        }.items():
            with self.subTest(case=case):
                actual = self.wire(steps, scenario=case)
                self.compare_reference(actual, case)
                self.assertEqual(actual["selectionSource"], "flag")
                if case == "failed":
                    # Upstream receives its own supplied provider message/remediation.
                    # Invoke the same finding policy but assert native fixture-safe wording.
                    self.assertEqual(actual["runtimeMessage"], "Docker info failed with HTTP 503.")
                    self.assertEqual(actual["check"]["solutions"], [
                        {"kind": "manual", "description": "Check the engine and its Unix socket."},
                    ])

    def test_aggregate_completion_with_section_self_failure(self):
        self.assertEqual(self.wire([], "full-deadline-completion"), REFERENCE["fullDeadlineCompletion"])

    def test_registry_refusals_do_not_dispatch(self):
        self.assertIsNone(self.wire([], "unexpected-scenario", code=2))
        for scenario, refusal in [
            ("unknown", "RegistryUnknown"), ("load-failed", "RegistryLoadFailed"),
            ("mismatch", "RegistryMismatch"), ("backend-mismatch", "EngineMismatch"),
            ("missing-engine", "EngineRequired"),
        ]:
            with self.subTest(scenario=scenario):
                self.assertEqual(self.wire([], scenario, code=3), refusal)

    def test_missing_and_refused(self):
        with fixture() as path:
            self.assert_failure(self.call(path, "read"), "SocketMissing")
            with socket.socket(socket.AF_UNIX) as server:
                server.bind(str(path))
            self.assert_failure(self.call(path, "read"), "ConnectionRefused")

    @unittest.skipUnless(sys.platform == "linux" and os.geteuid() != 0, "requires unprivileged Linux socket modes")
    def test_access_is_distinct_from_http_denial(self):
        with fixture() as path, socket.socket(socket.AF_UNIX) as server:
            previous = os.umask(0o777)
            try:
                server.bind(str(path))
            finally:
                os.umask(previous)
            server.listen()
            self.assert_failure(self.call(path, "read"), "SocketAccessDenied")
        self.assert_failure(self.wire([(INFO, 403, b"PRIVATE")]), {"Http": {"0": 403}})

    def assert_failure(self, actual, diagnostic):
        self.assertFalse(actual["statusKnown"])
        self.assertFalse(actual["runtime"]["running"])
        self.assertEqual(actual["readFailure"], diagnostic)
        self.assertNotIn("identity", actual)

    def test_http_negotiation_and_identity_share_body(self):
        rejected = b'{"message":"client version 1.43 is too old. Minimum supported API version is 1.44","ID":"PRIVATE-wrong"}'
        for body, parts, source in [
            (DATA, ["docker", DATA["ID"]], "DockerId"),
            ({**DATA, "BuildahVersion": None}, ["podman", DATA["Name"], DATA["DockerRootDir"]], "PodmanCompatibleTuple"),
        ]:
            with self.subTest(source=source):
                actual = self.wire([(INFO, 400, rejected), ("/v1.44/info", 200, json.dumps(body).encode())])
                digest = hashlib.sha256(json.dumps(parts, separators=(",", ":")).encode()).hexdigest()
                self.assertEqual(actual["identity"], {"source": source, "fingerprint": digest})
                self.assertTrue(actual["statusKnown"])

    def test_status_and_identity_are_independent(self):
        for body in (b'', b'{}', b'{"Name":"PRIVATE"}', b'{"ID":""}', b'{"ID":7}',
                     b'{"ID":"PRIVATE-one","ID":"PRIVATE-two"}'):
            with self.subTest(body=body):
                actual = self.wire([(INFO, 200, body)])
                self.assertTrue(actual["statusKnown"])
                self.assertNotIn("identity", actual)

    def test_invalid_info_and_interruption(self):
        for data in (b'{"PRIVATE":', b'["PRIVATE"]'):
            with self.subTest(data=data):
                actual = self.wire([(INFO, 200, data)])
                self.assert_failure(actual, "InvalidInfo")
                self.assertEqual(actual["check"]["context"]["failure"], "ProviderCapabilityError")
        self.assertEqual(self.wire([(INFO, None, b"")], "cancel", 3), "Cancelled")

    def test_transport_timeout_stays_distinct_from_section_deadline(self):
        actual = self.wire([(INFO, None, b"")])
        self.assert_failure(actual, "Timeout")
        self.assertFalse(actual["requiresTimeoutSelfCheck"])


    def test_budget_is_shared_across_negotiation(self):
        first = (INFO, 400, b'client version 1.43 is too old. Minimum supported API version is 1.44')
        retry = "/v1.44/info"
        ready = self.wire([first, (retry, 200, b'{}')], "budget", first_delay=0.15)
        self.assertTrue(ready["runtime"]["running"])
        start = time.monotonic()
        expired = self.wire([first, (retry, None, b'')], "budget", first_delay=0.65)
        self.assertLess(time.monotonic() - start, 1.50)
        self.compare_reference(expired, "deadline")
        self.assertEqual(self.wire([first, (retry, None, b'')], "budget-cancel",
                                   code=3, first_delay=0.15), "Cancelled")

    def test_budget_holds_silent_and_delayed_peers(self):
        self.compare_reference(self.wire([(INFO, None, b'')], "budget"), "deadline")
        self.compare_reference(self.wire([], "budget-zero"), "deadline")
        self.assertEqual(self.wire([], "budget-invalid", code=3), "InvalidRequest")
        self.assertEqual(self.wire([(INFO, None, b'')], "budget-cancel", code=3), "Cancelled")

    def test_budget_preserves_invalid_and_oversized_failures(self):
        bad = self.wire([(INFO, 200, b'{"PRIVATE":')], "budget")
        self.assert_failure(bad, "InvalidInfo")
        large = self.wire([(INFO, 200, b'PRIVATE' * 600000)], "budget")
        self.assert_failure(large, "TooLarge")
        self.assertFalse(large["requiresTimeoutSelfCheck"])


@unittest.skipUnless(os.environ.get("LANDO_TEST_UNIX_INFO") == "1", "alternate Unix info transport")
class UnixInfoFraming(unittest.TestCase):
    def test_complete_responses(self):
        ok = b"HTTP/1.1 200 OK\r\n"
        for frame in [
            ok + b"Content-Length: 2\r\n\r\n{}",
            ok + b"Transfer-Encoding: chunked\r\n\r\n1\r\n{\r\n1\r\n}\r\n0\r\nTrailer: PRIVATE\r\n\r\n",
            ok + b"Connection: close\r\n\r\n{}",
            b"HTTP/1.1 103 Early Hints\r\nLink: PRIVATE\r\n\r\n" + ok + b"Content-Length: 2\r\n\r\n{}",
        ]:
            with self.subTest(frame=frame):
                result = DoctorRead().wire([(INFO, "raw", frame)], "budget")
                self.assertEqual(result["findingCompletion"], {"ok": True, "exitCode": 0})
                self.assertTrue(result["runtime"]["running"])

    def test_rejects_ambiguous_or_incomplete_framing(self):
        ok = b"HTTP/1.1 200 OK\r\n"
        for frame in [
            b"HTTP/1.1 PRIVATE\r\n\r\n",
            b"HTTP/1.1 101 Switching Protocols\r\n\r\n",
            ok + b"Content-Length: 3\r\n\r\n{}",
            ok + b"Content-Length: 2\r\nContent-Length: 1\r\n\r\n{}",
            ok + b"Content-Length: 2\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\n\r\n",
            ok + b"Transfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n",
            ok + b"Transfer-Encoding: chunked\r\n\r\nG\r\nPRIVATE",
            ok + b"Content-Length: 2\r\n\r\n{}" + ok + b"\r\n",
            b"HTTP/1.1 103 Early Hints\r\n\r\n",
        ]:
            with self.subTest(frame=frame):
                result = DoctorRead().wire([(INFO, "raw", frame)], "budget")
                DoctorRead().assert_failure(result, "Unavailable")

    def test_header_and_declared_chunk_limits(self):
        ok = b"HTTP/1.1 200 OK\r\n"
        for frame in [
            ok + b"X-Test: " + b"x" * (64 * 1024),
            ok + b"Transfer-Encoding: chunked\r\n\r\n400001\r\n",
        ]:
            result = DoctorRead().wire([(INFO, "raw", frame)], "budget")
            DoctorRead().assert_failure(result, "TooLarge")


if __name__ == "__main__":
    unittest.main()
