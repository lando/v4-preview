"""Drive the native fixture over two pipes. No engine or socket is involved."""
import json
import subprocess
import sys
import threading
import unittest
from copy import deepcopy

BINARY = sys.argv.pop(1)
IDS = {"web": "a" * 64, "db": "b" * 64}
NAMES = {s: "lando-demo--" + s for s in IDS}
ERROR = {"status": 500, "body": {"message": "PRIVATE"}}


def state(status, **fields):
    return {"Status": status, "Running": status == "running", **fields}


class Peer:
    def __init__(self, previous, profile, override):
        self.staged = deepcopy(previous)
        self.profile = profile
        self.override = override
        self.trace = []

    def reply(self, request):
        method, path = request["method"], request["path"]
        route = (method, path)
        for service in IDS:
            name, cid = NAMES[service], IDS[service]
            if route in (("GET", f"/containers/{name}/json"), ("GET", f"/containers/{cid}/json")):
                op = "inspect"
            elif route == ("POST", f"/containers/create?name={name}"):
                op = "create"
            elif route == ("POST", f"/containers/{name if service == 'web' else cid}/start"):
                op = "start"
            elif route == ("POST", f"/containers/{cid}/stop"):
                op = "stop"
            else:
                continue
            if service == "db" and self.profile == "single":
                break
            self.trace.append((op, service))
            if self.override:
                response = self.override(self.staged, op, service)
                if response is not None:
                    return response
            if op == "inspect":
                if service not in self.staged:
                    return {"status": 404}
                return {"status": 200, "body": self.staged[service]}
            if op == "create":
                if service in self.staged:
                    return {"status": 409}
                if request["minimumApiVersions"] != ["1.48"] or request["body"]["name"] != name:
                    raise AssertionError("invalid creation contract")
                labels = request["body"]["Labels"]
                if (labels["dev.lando.app"] != "demo" or labels["dev.lando.service"] != service
                        or not labels["dev.lando.create-config"]):
                    raise AssertionError("invalid create labels")
                self.staged[service] = {
                    "Id": cid, "Name": "/" + name, "Config": {"Labels": labels},
                    "State": state("created"),
                }
                return {"status": 201, "body": {"Id": cid}}
            row = self.staged[service]
            if row["State"]["Running"] == (op == "start"):
                return {"status": 304}
            if op == "stop" or (service == "db" and self.profile == "job"):
                row["State"] = state("exited", ExitCode=0)
            elif service == "db":
                row["State"] = state("running", Health={"Status": "healthy"})
            else:
                row["State"] = state("running")
            return {"status": 204}
        raise AssertionError(f"unexpected engine request {route}")


class Transaction(unittest.TestCase):
    def setUp(self):
        self.store = {}

    def run_fixture(self, action, profile="single", *, override=None, rollback=False):
        peer = Peer(self.store, profile, override)
        self.trace = peer.trace
        args = [BINARY, action] + ([] if profile == "single" else [profile])
        with subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, text=True, env={}) as process:
            timeout = threading.Timer(5, process.kill)
            timeout.start()
            try:
                for line in process.stdout:
                    self.assertNotIn("PRIVATE", line)
                    frame = json.loads(line)
                    if "outcome" in frame:
                        break
                    reply = peer.reply(frame)
                    process.stdin.write(json.dumps(reply, separators=(",", ":")) + "\n")
                    process.stdin.flush()
                else:
                    self.fail("missing transaction outcome: " + process.stderr.read())
                process.stdin.close()
                self.assertEqual(process.stdout.read(), "")
                self.assertEqual(process.stderr.read(), "")
                self.assertEqual(process.wait(), 1 if rollback else 0)
            finally:
                timeout.cancel()
                if process.poll() is None:
                    process.kill()
        self.assertEqual(set(frame), {"outcome", "reason", "changed"})
        self.assertIsInstance(frame["reason"], str)
        self.assertIs(type(frame["changed"]), int)
        self.assertGreaterEqual(frame["changed"], 0)
        self.assertEqual(frame["outcome"], "rollback" if rollback else "commit")
        if rollback:
            self.assertEqual(frame["changed"], 0)
            self.assertRegex(frame["reason"], r"^Refusal\.[A-Za-z]+$")
        else:
            self.assertEqual(frame["reason"], "")
            self.assertLessEqual(frame["changed"], 1 if profile == "single" else 2)
            self.store = peer.staged
        return frame

    def mutations(self):
        return [entry for entry in self.trace if entry[0] != "inspect"]

    def test_lifecycle(self):
        self.assertEqual(self.run_fixture("stop")["changed"], 0)
        self.assertEqual(self.run_fixture("create")["changed"], 1)
        self.assertEqual(self.store["web"]["State"], state("created"))
        self.assertEqual(self.run_fixture("create")["changed"], 0)
        self.assertEqual(self.run_fixture("start")["changed"], 1)
        self.assertEqual(self.store["web"]["State"], state("running"))
        self.assertEqual(self.run_fixture("start")["changed"], 0)
        self.assertEqual(self.run_fixture("stop")["changed"], 1)
        self.assertEqual(self.store["web"]["State"], state("exited", ExitCode=0))
        self.assertEqual(self.run_fixture("stop")["changed"], 0)

    def test_pair_order(self):
        self.assertEqual(self.run_fixture("start", "pair")["changed"], 2)
        self.assertEqual(self.mutations(), [("create", "db"), ("start", "db"),
                                            ("create", "web"), ("start", "web")])
        self.run_fixture("stop", "pair")
        self.assertEqual(self.mutations(), [("stop", "web"), ("stop", "db")])

    def test_completion(self):
        self.run_fixture("start", "job")
        self.assertEqual(self.store["db"]["State"], state("exited", ExitCode=0))
        self.assertTrue(self.store["web"]["State"]["Running"])
        self.run_fixture("start", "job")
        self.assertEqual(self.mutations(), [("start", "db")])

    def test_stale_completion_on_unchanged_start(self):
        self.run_fixture("start", "job")
        before = deepcopy(self.store)

        def unchanged(rows, op, service):
            if op == "start" and service == "db":
                return {"status": 304}

        result = self.run_fixture("start", "job", override=unchanged, rollback=True)
        self.assertEqual(result["reason"], "Refusal.NotReady")
        self.assertEqual(self.store, before)

    def test_single_reply_per_request(self):
        with subprocess.Popen([BINARY, "create"], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as child:
            try:
                child.stdin.write(b'{"status":404}\n{')
                child.stdin.flush()
                # Keep stdin open. Rejection must not depend on EOF.
                self.assertEqual(child.wait(timeout=3), 1)
                lines = child.stdout.read().splitlines()
                self.assertEqual(len(lines), 2)
                self.assertEqual(json.loads(lines[-1])["reason"], "Refusal.Protocol")
            finally:
                if child.poll() is None:
                    child.kill()

    def test_foreign(self):
        self.run_fixture("create")
        seed = deepcopy(self.store)
        keys = ("app", "app-root", "service", "provider", "role", "data-root",
                "scratch", "scratch-id", "owner", "create-config", "parked")
        for key in keys:
            with self.subTest(key=key):
                self.store = deepcopy(seed)
                self.store["web"]["Config"]["Labels"]["dev.lando." + key] = "PRIVATE"
                self.run_fixture("start", rollback=True)
                self.assertEqual(self.mutations(), [])

    def test_foreign_stop(self):
        self.run_fixture("start")
        self.store["web"]["Config"]["Labels"]["com.lando.app"] = "PRIVATE"
        self.run_fixture("stop", rollback=True)
        self.assertEqual(self.mutations(), [])
        self.assertTrue(self.store["web"]["State"]["Running"])

    def test_invalid_replies(self):
        for response in [
            {"status": 0},
            {"status": 200, "body": {"Id": "PRIVATE"}},
            {"status": 200, "body": {"Id": IDS["web"], "Config": {}}},
            ERROR,
        ]:
            with self.subTest(response=response):
                self.run_fixture("create", rollback=True, override=lambda *_: response)
                self.assertEqual(self.trace, [("inspect", "web")])

    def test_bad_create_result_never_starts(self):
        for body in ({}, {"Id": "PRIVATE"}, {"Id": "a" * 63}):
            with self.subTest(body=body):
                def malformed(rows, op, service):
                    if op == "create":
                        return {"status": 201, "body": body}

                self.run_fixture("start", rollback=True, override=malformed)
                self.assertEqual(self.mutations(), [("create", "web")])

    def test_ownership_change_between_preflight_and_action(self):
        self.run_fixture("start")

        def foreign(rows, op, service):
            if op == "inspect" and len(self.trace) == 2:
                rows[service]["Config"]["Labels"]["dev.lando.data-root"] = "PRIVATE"

        result = self.run_fixture("stop", override=foreign, rollback=True)
        self.assertEqual(result["reason"], "Refusal.Foreign")
        self.assertEqual(self.mutations(), [])

    def test_racing_start_and_stop(self):
        self.run_fixture("create")

        def raced(rows, op, service):
            if op in ("start", "stop"):
                rows[service]["State"] = state("running" if op == "start" else "exited")
                return {"status": 304}

        for action in ("start", "stop"):
            self.assertEqual(self.run_fixture(action, override=raced)["changed"], 0)
            self.assertEqual(self.trace[-2:], [(action, "web"), ("inspect", "web")])

    def test_failed_mutation_rolls_back_other_services(self):
        for action in ("create", "start", "stop"):
            with self.subTest(action=action):
                self.store = {}
                if action == "stop":
                    self.run_fixture("start", "pair")
                before = deepcopy(self.store)
                target = (action, "db" if action == "stop" else "web")
                self.run_fixture(action, "pair", rollback=True,
                                 override=lambda rows, op, s: ERROR if (op, s) == target else None)
                self.assertIn(target, self.mutations())
                self.assertEqual(self.store, before)

    def test_create_conflict_requires_fresh_ownership(self):
        self.run_fixture("create")
        seed = self.store["web"]
        for conflict in ("missing", "foreign", "owned"):
            with self.subTest(conflict=conflict):
                self.store = {}

                def race(rows, op, service):
                    if op == "create":
                        if conflict != "missing":
                            rows[service] = deepcopy(seed)
                        if conflict == "foreign":
                            rows[service]["Config"]["Labels"]["dev.lando.app"] = "PRIVATE"
                        return {"status": 409, "body": {"message": "PRIVATE"}}

                frame = self.run_fixture("create", override=race, rollback=conflict != "owned")
                self.assertEqual(frame["changed"], 0)
                self.assertEqual(self.trace[-2:], [("create", "web"), ("inspect", "web")])
                self.assertEqual(self.store, {"web": seed} if conflict == "owned" else {})

    def test_cancellation_after_partial_start(self):
        def cancel(rows, op, service):
            if op == "start" and service == "web":
                return {"status": 0, "cancelled": True}

        result = self.run_fixture("start", "pair", override=cancel, rollback=True)
        self.assertEqual(result["reason"], "Refusal.Cancelled")
        self.assertIn(("start", "db"), self.mutations())
        self.assertEqual(self.trace[-1], ("start", "web"))
        self.assertEqual(self.store, {})

    def test_failed_stop_with_verified_exit(self):
        self.run_fixture("start")

        def stopped(rows, op, service):
            if op == "stop":
                rows[service]["State"] = state("exited", ExitCode=0)
                return ERROR

        self.assertEqual(self.run_fixture("stop", override=stopped)["changed"], 1)
        self.assertEqual(self.trace[-2:], [("stop", "web"), ("inspect", "web")])

    def test_transient_health_and_final_recheck(self):
        checks = 0

        def health(rows, op, service):
            nonlocal checks
            if op == "inspect" and service == "db" and ("start", "db") in self.trace:
                checks += 1
                rows["db"]["State"]["Health"]["Status"] = "starting" if checks < 3 else "healthy"

        self.run_fixture("start", "pair", override=health)
        self.assertGreaterEqual(checks, 4)
        self.assertTrue(self.store["web"]["State"]["Running"])

    def test_dependency_lost_before_web_start(self):
        checks = 0

        def lost(rows, op, service):
            nonlocal checks
            if op == "inspect" and service == "db" and ("start", "db") in self.trace:
                checks += 1
                if checks == 2:
                    rows["db"]["State"] = state("exited", ExitCode=1)

        self.run_fixture("start", "pair", override=lost, rollback=True)
        self.assertNotIn(("start", "web"), self.trace)
        self.assertEqual(self.store, {})

    def test_replacement_after_start(self):
        def replace(rows, op, service):
            if op == "inspect" and service == "db" and "db" in rows and rows["db"]["State"]["Running"]:
                rows["db"]["Id"] = "e" * 64

        result = self.run_fixture("start", "pair", override=replace, rollback=True)
        self.assertEqual(result["reason"], "Refusal.Replaced")
        self.assertEqual(self.mutations(), [("create", "db"), ("start", "db")])
        self.assertEqual(self.store, {})

    def test_gate_loss_during_consumer_creation(self):
        def lose_db(rows, op, service):
            if op == "create" and service == "web":
                rows["db"]["State"] = state("exited", ExitCode=1)

        result = self.run_fixture("start", "pair", override=lose_db, rollback=True)
        self.assertEqual(result["reason"], "Refusal.NotReady")
        self.assertNotIn(("start", "web"), self.trace)
        self.assertEqual(self.store, {})

    def test_stop_404_requires_absence(self):
        self.run_fixture("start", "pair")

        def stale(rows, op, service):
            if op == "stop":
                return {"status": 404}

        self.run_fixture("stop", "pair", override=stale, rollback=True)
        self.assertEqual(self.mutations(), [("stop", "web")])
        self.assertTrue(self.store["web"]["State"]["Running"])

        def disappeared(rows, op, service):
            if op == "stop":
                del rows[service]
                return {"status": 404}

        self.assertEqual(self.run_fixture("stop", "pair", override=disappeared)["changed"], 0)
        self.assertEqual(self.store, {})

    def test_duplicate_container_identity(self):
        self.run_fixture("create", "pair")
        self.store["db"]["Id"] = self.store["web"]["Id"]
        self.run_fixture("start", "pair", rollback=True)
        self.assertEqual(self.mutations(), [])

    def test_invalid_frames_and_unsupported_targets(self):
        for data in (b"", b"{PRIVATE}\n", b"x" * 65536):
            result = subprocess.run([BINARY, "start"], input=data, capture_output=True, timeout=3)
            self.assertEqual(result.returncode, 1)
            self.assertNotIn(b"PRIVATE", result.stdout + result.stderr)
            self.assertEqual(json.loads(result.stdout.splitlines()[-1])["reason"], "Refusal.Protocol")
        for args in (["remove"], ["start", "/not-an-endpoint"], ["start", "single", "extra"]):
            result = subprocess.run([BINARY, *args], input=b"", capture_output=True, timeout=3)
            self.assertEqual((result.returncode, result.stdout, result.stderr), (2, b"", b""))

    def test_gate_failures(self):
        for profile, observed in [
            ("pair", state("running", Health={"Status": "unhealthy"})),
            ("pair", state("running")),
            ("job", state("exited", ExitCode=1)),
            ("job", state("exited")),
            ("job", state("exited", ExitCode=0, Restarting=True)),
            ("job", state("dead", ExitCode=0)),
        ]:
            with self.subTest(observed=observed):
                def change(rows, op, service):
                    if op == "inspect" and service == "db" and ("start", "db") in self.trace:
                        rows["db"]["State"] = observed

                self.run_fixture("start", profile, override=change, rollback=True)
                self.assertEqual(self.mutations(), [("create", "db"), ("start", "db")])
                self.assertEqual(self.store, {})


if __name__ == "__main__":
    unittest.main()
