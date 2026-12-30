"""Compiled provider CLI tests. The peer helper binds a fresh temp Unix socket."""
import copy
import hashlib
import os
import json
import socket
import time
import unittest

import test_transport as harness
from test_transport import LIST, peer, request

APP, ROOT, SERVICE, CID = "demo", "/synthetic/demo", "web", "a" * 64
ENGINE = {"ID": "PRIVATE-unique-engine"}
FINGERPRINT = hashlib.sha256(b'["docker","PRIVATE-unique-engine"]').hexdigest()
LABELS = json.loads(os.environ["LANDO_TEST_SERVICE_LABELS"])
assert "dev.lando.provider" not in LABELS
ROW = {"Id": CID, "State": "running", "Names": ["/PRIVATE"], "Labels": LABELS}
INSPECT = {"Id": CID, "Config": {"Labels": LABELS, "Env": ["SECRET=PRIVATE"]},
           "State": {"Running": True, "Health": {"Status": "healthy", "Log": [{"Output": "PRIVATE"}]}}}
LIST_ARGS = ["docker", "app-list", APP, ROOT, FINGERPRINT, "5000"]
INSPECT_ARGS = ["docker", "app-inspect", APP, ROOT, FINGERPRINT, "5000", SERVICE, CID]
INFO, SCOPED, ITEM = "/info", LIST.replace("lando.app", "lando.app%3Ddemo"), "/containers/" + CID + "/json"


def reply(path, data, status=200, version="1.43"):
    return ("/v" + version + path, status, "", json.dumps(data).encode())


class AppRead(unittest.TestCase):
    sequence = harness.Transport.sequence

    def test_list_and_inspect(self):
        first = [reply(INFO, ENGINE), reply(SCOPED, [ROW])]
        result = self.sequence(LIST_ARGS, first + [reply(INFO, ENGINE)])
        self.assertEqual(result, {"source": "MatchedFingerprint", "result": {"Listed": {"0": [{"service": SERVICE, "status": "running"}]}}})
        result = self.sequence(INSPECT_ARGS, first + [reply(ITEM, INSPECT), reply(INFO, ENGINE)])
        self.assertEqual(result["result"]["Inspected"]["0"]["health"], "healthy")
        self.assertNotIn(CID, json.dumps(result))
        current_args = LIST_ARGS.copy()
        current_args[4] = "observe"
        observed = self.sequence(current_args, first + [reply(INFO, ENGINE)])
        self.assertEqual(observed["source"], "SelectedEndpoint")
        self.assertEqual(observed["result"], {"Listed": {"0": [{"service": SERVICE, "status": "running"}]}})

    def test_negotiates_once_and_reuses_prefix(self):
        first = ("/v1.43/info", 400, "Min-API-Version: 1.44\r\n", b"client version 1.43 is too old")
        result = self.sequence(INSPECT_ARGS, [first] + [
            reply(path, data, version="1.44") for path, data in
            [(INFO, ENGINE), (SCOPED, [ROW]), (ITEM, INSPECT), (INFO, ENGINE)]
        ])
        self.assertEqual(result["result"]["Inspected"]["0"]["service"], SERVICE)
        self.assertNotIn(CID, json.dumps(result))

    def test_absent_from_list_or_inspect(self):
        for rows, inspect in [([], []), ([ROW], [reply(ITEM, {"message": "PRIVATE"}, 404)])]:
            self.assertEqual(self.sequence(INSPECT_ARGS,
                [reply(INFO, ENGINE), reply(SCOPED, rows)] + inspect + [reply(INFO, ENGINE)]),
                {"source": "MatchedFingerprint", "result": "Absent"})

    def test_refuses_foreign_or_duplicate_rows(self):
        for label in ("dev.lando.app", "dev.lando.app-root", "dev.lando.service"):
            row = copy.deepcopy(ROW)
            del row["Labels"][label]
            err = self.sequence(INSPECT_ARGS, [reply(INFO, ENGINE), reply(SCOPED, [row])], 1)
            self.assertIn("identity changed", err["message"])
        err = self.sequence(LIST_ARGS, [reply(INFO, ENGINE), reply(SCOPED, [ROW, ROW])], 1)
        self.assertIn("identity changed", err["message"])

    def test_rejects_contradictory_labels_and_replacement_service(self):
        for key, value in [
            ("dev.lando.provider", "podman"), ("dev.lando.role", "data-helper"),
            ("dev.lando.scratch", "TRUE"), ("dev.lando.scratch-id", APP),
            ("dev.lando.data-root", "/PRIVATE"), ("dev.lando.owner", "PRIVATE"),
            ("com.lando.app", "PRIVATE"), ("dev.lando.agent-session", "PRIVATE"),
        ]:
            for mode in ("list", "inspect"):
                expected = copy.deepcopy(ROW if mode == "list" else INSPECT)
                (expected["Labels"] if mode == "list" else expected["Config"]["Labels"])[key] = value
                steps = [reply(INFO, ENGINE), reply(SCOPED, [expected if mode == "list" else ROW])]
                if mode == "inspect":
                    steps.append(reply(ITEM, expected))
                self.assertIn("identity changed", self.sequence(INSPECT_ARGS, steps, 1)["message"])
        changed = dict(ROW, Id="b" * 64)
        for args, rows in [(INSPECT_ARGS, [changed]), (LIST_ARGS, [ROW, changed])]:
            steps = [reply(INFO, ENGINE), reply(SCOPED, rows)]
            self.assertIn("identity changed", self.sequence(args, steps, 1)["message"])

    def test_refuses_changed_read(self):
        first = [reply(INFO, ENGINE), reply(SCOPED, [ROW])]
        item = copy.deepcopy(INSPECT)
        item["Config"]["Labels"]["dev.lando.app-root"] = "/PRIVATE"
        err = self.sequence(INSPECT_ARGS, first + [reply(ITEM, item)], 1)
        self.assertIn("identity changed", err["message"])
        for steps in [[reply(INFO, {"ID": "PRIVATE-replacement"})],
                      first + [reply(ITEM, INSPECT), reply(INFO, {"ID": "PRIVATE-replacement"})]]:
            err = self.sequence(INSPECT_ARGS, steps, 1)
            self.assertIn("could not be verified", err["message"])
        duplicate = ("/v1.43/info", 200, "", b'{"ID":"PRIVATE-unique-engine","ID":"PRIVATE-other"}')
        self.assertEqual(self.sequence(LIST_ARGS, [duplicate], 1)["_tag"], "ProviderCapabilityError")

    def test_invalid_input_never_connects(self):
        for index, value in [(2, "demo%22"), (3, "/a/../b"), (4, "other"), (5, "5001"), (6, ""), (7, "a")]:
            args = INSPECT_ARGS.copy()
            args[index] = value
            self.sequence(args, [], 1)
        zero = LIST_ARGS[:-1] + ["0"]
        self.assertIn("deadline", self.sequence(zero, [], 1)["message"])

    def test_cancel_and_shared_deadline(self):
        first = reply(INFO, ENGINE)
        for path, prefix in [(SCOPED, [first]), (ITEM, [first, reply(SCOPED, [ROW])]),
                             (INFO, [first, reply(SCOPED, [ROW]), reply(ITEM, INSPECT)])]:
            self.sequence(INSPECT_ARGS, prefix + [("/v1.43" + path, None, "", b"")], 130, True)
        args = LIST_ARGS[:-1] + ["1000"]
        with peer(*args) as (server, proc):
            with request(server) as (conn, line):
                self.assertEqual(line, b"GET /v1.43/info HTTP/1.1")
                time.sleep(0.65)
                data = json.dumps(ENGINE).encode()
                conn.sendall(f"HTTP/1.1 200 OK\r\nContent-Length: {len(data)}\r\n\r\n".encode() + data)
            with request(server) as (_, line):
                self.assertEqual(line, f"GET /v1.43{SCOPED} HTTP/1.1".encode())
                out, err = proc.communicate(timeout=0.8)
            self.assertEqual((proc.returncode, out), (1, b""))
            self.assertIn(b"deadline", err)
            self.assertNotIn(b"PRIVATE", err)
            server.setblocking(False)
            with self.assertRaises(BlockingIOError):
                server.accept()


if __name__ == "__main__":
    unittest.main()
