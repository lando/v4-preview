"""Closed acceptance runner. No supplied endpoint, project, or image."""
import json
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import threading
import unittest
from unittest.mock import patch
import uuid
from urllib.parse import quote

from wire import PeerWire

BINARY = Path(sys.argv.pop(1)).resolve()
IMAGE = "golang:1.23.12-alpine@sha256:383395b794dffa5b53012a212365d40c8e37109a626ca30d6151c8348d380b5f"
LIMITS = {"NetworkMode": "none", "IpcMode": "private", "Privileged": False, "ReadonlyRootfs": True,
          "CapDrop": ["ALL"], "SecurityOpt": ["no-new-privileges"], "PidsLimit": 16}


class Engine:
    """One fresh image and zero or one containers. End of context discards the engine."""
    def __init__(self):
        self.cid = secrets.token_hex(32)
        self.lease = dict(kind="synthetic-pair-v1", engine=str(uuid.uuid4()),
                          run=secrets.token_hex(16), image_id=secrets.token_hex(32))
        self.state = None
        self.trace = []
        self.mutations = []
        self.counts = {}
        # Faults after a request may mask a completed transition. Rejections
        # happen before creation. Neither permits adopting or retrying.
        self.fault = None
        self.reject = None

    def bind(self, wire):
        lease = self.lease
        lease["endpoint"] = wire.endpoint
        app = "proof-" + lease["run"]
        self.name = f"lando-{app}--web"
        labels = {"dev.lando.app": app, "dev.lando.app-root": "/synthetic/" + lease["run"],
                  "dev.lando.provider": "docker", "dev.lando.service": "web",
                  "dev.lando.acceptance": wire.endpoint}
        self.config = {"Labels": labels, "User": "65534:65534", "Image": IMAGE,
                       "Entrypoint": ["/bin/sleep"], "Cmd": ["30"]}
        root = "/containers/" + self.cid
        self.routes = {
            ("GET", "/info"): "info",
            ("GET", "/containers/json?all=true"): "inventory",
            ("GET", "/images/" + quote(IMAGE, safe="") + "/json"): "image",
            ("POST", "/containers/create?name=" + self.name): "create",
            ("GET", root + "/json"): "inspect",
            ("POST", root + "/start"): "start",
            ("POST", root + "/stop?t=2"): "stop",
            ("DELETE", root): "remove",
        }

    def __call__(self, method, path, body):
        if not path.startswith("/v1.44/"):
            raise AssertionError("unexpected version")
        op = self.routes[method, path[6:]]
        self.trace.append(op)
        self.counts[op] = self.counts.get(op, 0) + 1
        if method != "GET":
            self.mutations.append(op)
        desired = dict(self.config, HostConfig=LIMITS) if op == "create" else None
        if json.dumps(body, sort_keys=True) != json.dumps(desired, sort_keys=True):
            raise AssertionError("unexpected request body")
        if op == "create" and self.reject:
            return self.reject, {"message": "PRIVATE"}
        result = self.respond(op)
        if self.fault:
            return self.fault(op, self.counts[op], *result)
        return result

    def respond(self, op):
        image = "sha256:" + self.lease["image_id"]
        if op == "info":
            return 200, dict(ID=self.lease["engine"], OSType="linux", SecurityOptions=["name=rootless"])
        if op == "image":
            return 200, dict(Id=image, Config={"Volumes": None}, Os="linux", Architecture="amd64",
                             RepoDigests=["golang@" + IMAGE.split("@")[1]])
        if op == "inventory":
            return 200, [] if self.state is None else [{"Id": self.cid}]
        if op == "inspect":
            if self.state is None:
                return 404, {"message": "PRIVATE"}
            state = dict(Status=self.state, Running=self.state == "running",
                         Paused=False, Restarting=False, Dead=False)
            return 200, dict(Id=self.cid, Image=image, Name="/" + self.name, HostConfig=dict(LIMITS),
                             Mounts=[], State=state, Config=dict(self.config, Env=["PRIVATE"]))
        before, after = {"create": (None, "created"), "start": ("created", "running"),
                         "stop": ("running", "exited"), "remove": ("exited", None)}[op]
        if self.state != before:
            raise AssertionError("invalid transition")
        self.state = after
        return (201, {"Id": self.cid}) if op == "create" else (204, None)


def send(process, payload):
    process.stdin.write(json.dumps(payload, separators=(",", ":")).encode() + b"\n")
    process.stdin.flush()


def drive(engine, *, lease_change=None, cancel=None, replace=None):
    with PeerWire(engine) as wire, subprocess.Popen([BINARY], stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, env={}) as child:
        timer = threading.Timer(10, child.kill)
        timer.start()
        try:
            engine.bind(wire)
            send(child, dict(engine.lease, **(lease_change or {})))
            for i in range(25):
                raw = child.stdout.readline(65537)
                if len(raw) > 65536 or b"PRIVATE" in raw:
                    raise AssertionError("unexpected output")
                event = json.loads(raw)
                if "outcome" in event:
                    break
                if event["endpoint"] != wire.endpoint:
                    raise AssertionError("wrong endpoint")
                status, value = wire.request(event["method"], event["path"], event.get("body"))
                send(child, dict(endpoint="0"*32 if replace == i else wire.endpoint, status=status,
                                 body=value, cancelled=cancel == i))
            else:
                raise AssertionError("request budget exceeded")
            child.stdin.close()
            if child.stdout.read() or child.stderr.read():
                raise AssertionError("unexpected diagnostics")
            code = child.wait()
            if code != (0 if event["outcome"] == "verified" else 1):
                raise AssertionError("unexpected process exit")
            return event
        finally:
            timer.cancel()
            timer.join()
            if child.poll() is None:
                child.kill()


class Acceptance(unittest.TestCase):
    def test_round_trip(self):
        first, second = Engine(), Engine()
        for peer in (first, second):
            self.assertEqual(drive(peer), dict(outcome="verified", reason=""))
            self.assertEqual(peer.trace, [
                "info", "inventory", "image", "create", "info", "inspect",
                "start", "info", "inspect", "stop", "info", "inspect",
                "remove", "info", "inspect", "inventory",
            ])
            self.assertIsNone(peer.state)
        self.assertNotEqual(first.name, second.name)
        self.assertNotEqual(first.lease["endpoint"], second.lease["endpoint"])

    def test_reject_lease(self):
        for field in ("kind", "endpoint", "engine", "image_id", "run"):
            peer = Engine()
            result = drive(peer, lease_change={field: "../not-a-lease"})
            self.assertEqual(result["outcome"], "discard")
            self.assertFalse(peer.trace)

    def refuse(self, op, update, expected, ordinal=1):
        peer = Engine()
        def change(name, count, status, value):
            return update(value) if (name, count) == (op, ordinal) else (status, value)
        peer.fault = change
        result = drive(peer)
        self.assertEqual(result["outcome"], "discard")
        self.assertRegex(result["reason"], r"^Failure\.[A-Za-z]+$")
        self.assertEqual(peer.mutations, expected)
        self.assertEqual(peer.trace[-1], op)

    def test_preflight(self):
        self.refuse("info", lambda v: (200, dict(v, SecurityOptions=[])), [])
        self.refuse("inventory", lambda v: (200, [{"Id": "PRIVATE"}]), [])
        self.refuse("image", lambda v: (404, None), [])
        self.refuse("image", lambda v: (200, dict(v, RepoDigests=[])), [])
        self.refuse("image", lambda v: (200, dict(v, Id="sha256:"+"a"*64)), [])
        self.refuse("image", lambda v: (200, dict(v, Config={"Volumes": {"/data": {}}})), [])

    def test_ownership_at_every_boundary(self):
        for n in range(1, 4):
            attempted = ["create", "start", "stop"][:n]
            self.refuse("info", lambda v: (200, dict(v, ID=str(uuid.uuid4()))), attempted, n+1)
            for alter in (
                lambda v: dict(v, Id="f"*64),
                lambda v: dict(v, Name="/other"),
                lambda v: dict(v, Image="sha256:"+"f"*64),
                lambda v: dict(v, Config=dict(v["Config"], Labels={})),
                lambda v: dict(v, Config=dict(v["Config"], User="0")),
                lambda v: dict(v, HostConfig=dict(LIMITS, Privileged=True)),
                lambda v: dict(v, Mounts=[{}]),
                lambda v: dict(v, HostConfig=dict(LIMITS, Binds=["unexpected"])),
                lambda v: dict(v, HostConfig=dict(LIMITS, PidMode="host")),
                lambda v: dict(v, HostConfig=dict(LIMITS, IpcMode="host")),
                lambda v: dict(v, HostConfig=dict(LIMITS, CapAdd=["unexpected"])),
                lambda v: dict(v, State=dict(v["State"], Dead=True)),
            ):
                self.refuse("inspect", lambda v: (200, alter(v)), attempted, n)

    def test_no_adoption_or_retry(self):
        for status in (200, 409, 500):
            peer = Engine()
            peer.reject = status
            self.assertEqual(drive(peer)["reason"], "Failure.Create")
            self.assertIsNone(peer.state)
            self.assertEqual(peer.mutations, ["create"])
        self.refuse("create", lambda v: (201, {"Id": "short"}), ["create"])
        all_ops = ["create", "start", "stop", "remove"]
        for n, op in enumerate(all_ops[1:], 2):
            self.refuse(op, lambda v: (500, {"message": "PRIVATE"}), all_ops[:n])
        self.refuse("inspect", lambda v: (200, {}), all_ops, 4)
        self.refuse("inventory", lambda v: (200, [{}]), all_ops, 2)

    def test_interruption_stops_requests(self):
        for i in range(16):
            for fault in ("replace", "cancel"):
                peer = Engine()
                self.assertEqual(drive(peer, **{fault: i})["outcome"], "discard")
                self.assertEqual(len(peer.trace), i+1)

    def test_protocol_bounds(self):
        for invalid in (b"", b"{\n", b"a" * 65536 + b"\n", b"{}\n{}\n"):
            result = subprocess.run([BINARY], input=invalid, capture_output=True, env={}, timeout=5)
            self.assertEqual(result.returncode, 1)
            self.assertEqual(result.stderr, b"")
            self.assertEqual(json.loads(result.stdout), {"outcome": "discard", "reason": "Failure.Protocol"})

    def test_stalled_peer(self):
        release = threading.Event()

        def stall(*_):
            release.wait(2)
            return 200, []

        with patch("wire._SECONDS", 0.1), PeerWire(stall) as wire:
            try:
                with self.assertRaises(TimeoutError):
                    wire.request("GET", "/info")
                with self.assertRaises(RuntimeError):
                    wire.request("GET", "/info")
            finally:
                release.set()

    def test_closed_wire(self):
        with PeerWire(lambda *_: (200, [])) as wire:
            for method, path in [("PUT", "/x"), ("GET", "http://example.invalid"), ("POST", "/a\nb")]:
                with self.assertRaises(ValueError):
                    wire.request(method, path)
            with self.assertRaises(ValueError):
                wire.request("POST", "/x", "a"*65536)
            self.assertEqual(wire.request("GET", "/info"), (200, []))
            wire._http.sock = None
            with self.assertRaises(RuntimeError):
                wire.request("GET", "/info")


if __name__ == "__main__":
    with patch.object(socket, "create_connection", side_effect=AssertionError("unexpected connect")), \
            patch.object(socket, "getaddrinfo", side_effect=AssertionError("unexpected DNS")):
        unittest.main()
