"""Process-level provider runtime tests against a scripted engine socket."""
from base64 import b64decode
import copy
import hashlib
from io import BytesIO
import json
import os
import re
import socket
import subprocess
import sys
import tempfile
from tarfile import open as open_tar
import threading
import time
from pathlib import Path
from urllib.parse import parse_qs

from request_engine import Engine
from test_managed import run_managed_checks

HERE = Path(__file__).resolve().parent
NATIVE = HERE.parents[1]
FIXTURE = HERE / "fixtures/plan.json"
DAEMON_PAYLOAD = "synthetic-daemon-secret"
DOCKER_TEST_DIGEST = "sha256:" + "f" * 64


def load_plan(fake_root):
    plan = json.loads(FIXTURE.read_text())
    plan["id"] = "app"
    plan["name"] = "app"
    plan["slug"] = "app"
    plan["root"] = f"{fake_root}/app"
    os.makedirs(plan["root"], exist_ok=True)
    plan["identity"] = {
        "appRoot": f"{fake_root}/app",
        "dataRoot": f"{fake_root}/.local/share/lando",
        "ownerKey": hashlib.sha256(f"owner\0{plan['root']}".encode()).hexdigest(),
        "dataName": "app",
    }
    os.makedirs(plan["identity"]["dataRoot"], exist_ok=True)
    plan.pop("networking", None)
    plan["stores"] = []
    plan["services"]["web"]["mounts"] = []
    plan["services"]["web"].pop("secretFiles", None)
    plan["services"]["web"].pop("buildSecrets", None)
    plan["services"]["web"]["artifact"] = {"kind": "ref", "ref": "test/image:1"}
    plan["services"]["web"]["endpoints"] = []
    plan["services"]["web"].pop("healthcheck", None)
    plan["services"]["web"]["extensions"]["@lando/core/service-features"] = {"buildSteps": []}
    return plan


class FakeEngine:
    def __init__(self, plan, scenario="apply", *, docker_minimum="1.43"):
        self.dir = tempfile.TemporaryDirectory(dir="/tmp")
        self.path = os.path.join(self.dir.name, "e.sock")
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.bind(self.path)
        self.sock.listen(32)
        self.plan = plan
        self.scenario = scenario
        self.docker_minimum = docker_minimum
        self.lock = threading.Lock()
        self.requests = []
        self.networks = {}
        self.exec_bodies = []
        self.exec_stdin = {}
        self.disconnect_ids = []
        self.created_labels = None
        self.container_id = "cid"
        self.container_count = 0
        self.seeded = False
        self.cut: tuple[str, bool] | None = None
        self.cut_entered = threading.Event()
        self.cut_release = threading.Event()
        self.running = False
        self.docker_image = False
        self.attached = {}
        self.start_entered = threading.Event()
        self.release_start = threading.Event()
        self.stop = False
        self.thread = threading.Thread(target=self.loop, daemon=True)
        self.thread.start()

    def loop(self):
        while not self.stop:
            try:
                c, _ = self.sock.accept()
            except OSError:
                return
            threading.Thread(target=self.handle, args=(c,), daemon=True).start()

    def handle(self, c):
        try:
            self.serve(c)
        except OSError:
            pass
        finally:
            try:
                c.close()
            except OSError:
                pass

    def read_request(self, c):
        data = b""
        while b"\r\n\r\n" not in data:
            d = c.recv(65536)
            if not d:
                return None
            data += d
        head, rest = data.split(b"\r\n\r\n", 1)
        lines = head.decode().split("\r\n")
        method, path, _ = lines[0].split(" ", 2)
        headers = {}
        for line in lines[1:]:
            k, v = line.split(":", 1)
            headers[k.strip().lower()] = v.strip()
        length = int(headers.get("content-length", "0"))
        body = rest
        while len(body) < length:
            d = c.recv(65536)
            if not d:
                break
            body += d
        return method, path, headers, body[:length], body[length:]

    def labels_json(self):
        p = self.plan
        return {
            "dev.lando.app": p["id"],
            "dev.lando.app-root": p["root"],
            "dev.lando.data-root": p["identity"]["dataRoot"],
            "dev.lando.owner": p["identity"]["ownerKey"],
            "dev.lando.provider": p["provider"],
        }

    def send(self, c, status, body=b"", content_type="application/json", extra=""):
        if isinstance(body, str):
            body = body.encode()
        head = f"HTTP/1.1 {status} X\r\nContent-Type: {content_type}\r\n"
        if body:
            head += f"Content-Length: {len(body)}\r\n"
        head += extra + "Connection: close\r\n\r\n"
        c.sendall(head.encode() + body)

    def send_chunked(self, c, chunks, content_type="application/json"):
        c.sendall((f"HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n").encode())
        for chunk in chunks:
            c.sendall(f"{len(chunk):x}\r\n".encode() + chunk + b"\r\n")
        c.sendall(b"0\r\n\r\n")

    def serve(self, c):
        req = self.read_request(c)
        if req is None:
            return
        method, path, headers, body, trailing = req
        with self.lock:
            self.requests.append((method, path, body))
        route = path.split("?", 1)[0]
        query = path.split("?", 1)[1] if "?" in path else ""
        if self.scenario == "docker":
            if not route.startswith(("/v1.43/", "/v1.44/")) or "/libpod/" in route:
                self.send(c, 400)
                return
            version, route = route.split("/", 2)[1:]
            if version == "v1.43" and self.docker_minimum == "1.44":
                self.send(c, 400, '{"message":"client version 1.43 is too old"}',
                          extra="Min-API-Version: 1.44\r\nAPI-Version: 1.44\r\n")
                return
            if route == "info" and method == "GET":
                self.send(c, 200, '{"ID":"test-docker-engine","DockerRootDir":"/var/lib/docker"}')
                return
            if route == "images/create" and method == "POST":
                expected = "fromImage=test%2Fimage&tag=1"
                if self.plan["services"]["web"]["artifact"].get("digest"):
                    expected = "fromImage=test%2Fimage%3A1%40sha256%3A" + "f" * 64
                if query != expected:
                    self.send(c, 400)
                    return
                self.docker_image = True
                self.send(c, 200, '{"status":"Pulled"}\n')
                return
            if route.startswith("images/test%2Fimage%3A1") and route.endswith("/json") and method == "GET":
                if self.docker_image:
                    self.send(c, 200, '{"Id":"img-1","Config":{"User":""}}')
                else:
                    self.send(c, 404)
                return
            route = "/v6.0.0/" + route
            if route.startswith("/v6.0.0/networks/") and route.endswith("/connect") and method == "POST":
                target = route[len("/v6.0.0/networks/"):-len("/connect")]
                name = next((name for name, network in self.networks.items() if target in (name, network["Id"])), None)
                data = json.loads(body)
                if name is None or data.get("Container") != "cid" or self.created_labels is None:
                    self.send(c, 404)
                    return
                self.attached[name] = data["EndpointConfig"]
                self.send(c, 200)
                return
        # ---- apply flow ----
        if route.startswith("/v6.0.0/networks/") and method == "GET":
            name = route[len("/v6.0.0/networks/"):]
            import urllib.parse
            name = urllib.parse.unquote(name)
            if name in self.networks:
                self.send(c, 200, json.dumps(self.networks[name]))
            else:
                self.send(c, 404, '{"message":"not found"}')
            return
        if route in ("/v6.0.0/networks/create", "/v6.0.0/libpod/networks/create") and method == "POST":
            data = json.loads(body)
            compat = route == "/v6.0.0/networks/create"
            name = data["Name" if compat else "name"]
            labels = data["Labels" if compat else "labels"]
            self.networks[name] = {"Id": "netid-" + name, "Name": name, "Driver": "bridge",
                                   "Labels": labels}
            self.send(c, 201, json.dumps({"Id": self.networks[name]["Id"]}))
            return
        if route == "/v6.0.0/libpod/info" and method == "GET":
            self.send(c, 200, json.dumps({
                "host": {"hostname": "test-host"},
                "store": {"graphRoot": "/var/lib/containers/storage"},
                "version": {"APIVersion": "6.0.0"},
            }))
            return
        if route.startswith("/v6.0.0/libpod/images/") and route.endswith("/json"):
            if self.scenario.startswith("pull-") or "lando-build-" in route:
                self.send(c, 404)
            else:
                self.send(c, 200, json.dumps({"Id": "img-1", "Config": {"Entrypoint": None, "User": ""}}))
            return
        if route in ("/v6.0.0/libpod/images/pull", "/v6.0.0/build") and method == "POST":
            if self.scenario == "build-cancel":
                self.start_entered.set()
                self.release_start.wait(10)
                return
            status = 502 if self.scenario.endswith("-http") else 200
            message = f"registry: too many requests; token={DAEMON_PAYLOAD}"
            failure = {"message": message} if self.scenario == "pull-http" else {
                "error": message if self.scenario == "pull-frame" else DAEMON_PAYLOAD,
            }
            self.send(c, status, json.dumps(failure))
            return
        if "/containers/create" in route and method == "POST":
            if self.scenario == "interrupted":
                if self.created_labels is not None:
                    self.send(c, 409)
                    return
                self.container_count += 1
                self.container_id = f"cid-{self.container_count}"
            request = json.loads(body)
            self.created_labels = request["Labels"]
            self.attached = dict(request.get("NetworkingConfig", {}).get("EndpointsConfig", {}))
            if not self.interrupt_reply(c, "create"):
                self.send(c, 201, json.dumps({"Id": self.container_id}))
            return
        if route.endswith("/archive") and method == "PUT":
            self.seeded = True
            if not self.interrupt_reply(c, "archive"):
                self.send(c, 200, b"")
            return
        if route.endswith("/start") and "/containers/" in route and "/exec/" not in route:
            if self.scenario == "resume":
                self.start_entered.set()
                self.release_start.wait(10)
                return
            if self.scenario == "cancel":
                time.sleep(30)
                return
            self.running = True
            if not self.interrupt_reply(c, "start"):
                self.send(c, 204, b"")
            return
        if route == "/v6.0.0/containers/cid/restart" and method == "POST":
            self.send(c, 204, b"")
            return
        # ---- remove flow ----
        if route == "/v6.0.0/containers/json" and method == "GET":
            import urllib.parse
            params = dict(p.split("=", 1) for p in query.split("&")) if query else {}
            filters = urllib.parse.unquote(params.get("filters", ""))
            if self.scenario == "remove" and "dev.lando.app=global" not in filters:
                self.send(c, 200, "[]")
            elif self.scenario == "remove":
                self.send(c, 200, json.dumps([{"Id": "globalcid", "Labels": {"dev.lando.app": "global"}},
                                              {"Id": "othercid", "Labels": {"dev.lando.app": "other"}}]))
            elif self.scenario == "interrupted":
                rows = [] if self.created_labels is None else [{
                    "Id": self.container_id, "Names": ["/lando-app--web"], "Labels": self.created_labels,
                }]
                self.send(c, 200, json.dumps(rows))
            else:
                labels = self.labels_json()
                labels["dev.lando.service"] = "web"
                self.send(c, 200, json.dumps([{
                    "Id": "cid", "Names": ["/lando-app--web"], "Labels": labels,
                    "State": "running", "Status": "Up",
                }]))
            return
        if route.startswith("/v6.0.0/containers/") and method == "DELETE":
            if self.scenario in ("docker", "interrupted"):
                self.created_labels = None
                self.seeded = self.running = False
            self.send(c, 204, b"")
            return
        if route.startswith("/v6.0.0/containers/") and route.endswith("/json") and method == "GET":
            name = route[len("/v6.0.0/containers/"):-5]
            import urllib.parse
            name = urllib.parse.unquote(name)
            if self.scenario in ("resume", "helper", "docker", "interrupted"):
                if self.created_labels is None or name not in (self.container_id, "lando-app--web"):
                    self.send(c, 404)
                    return
                self.send(c, 200, json.dumps({
                    "Id": self.container_id, "Name": "/lando-app--web",
                    "State": {"Status": "running" if self.running else "created", "Running": self.running,
                              "StartedAt": "2026-10-01T00:00:00Z" if self.running else "0001-01-01T00:00:00Z"},
                    "Config": {"Labels": self.created_labels},
                    "NetworkSettings": {"Networks": self.attached},
                }))
            elif name == "cid" or (self.scenario not in ("apply", "cancel") and name == "lando-app--web"):
                labels = self.labels_json()
                labels["dev.lando.service"] = "web"
                if self.scenario == "observe-foreign":
                    labels["dev.lando.app-root"] += "-foreign"
                running = self.scenario != "cancel"
                self.send(c, 200, json.dumps({
                    "Id": "cid",
                    "Name": "/lando-app--web",
                    "State": {"Status": "running" if running else "created", "Running": running, "ExitCode": 0},
                    "Config": {"Labels": labels},
                }))
            elif self.scenario == "remove" and name.startswith("lando-app"):
                labels = self.labels_json()
                self.send(c, 200, json.dumps({
                    "Id": "cid",
                    "State": {"Status": "running", "Running": True, "ExitCode": 0},
                    "Config": {"Labels": labels},
                }))
            else:
                self.send(c, 404, '{"message":"no such container"}')
            return
        # ---- exec flow ----
        if route.endswith("/exec") and method == "POST" and "/containers/" in route:
            data = json.loads(body)
            self.exec_bodies.append(data)
            if self.scenario == "exec-refused":
                self.send(c, 403, json.dumps({"message": DAEMON_PAYLOAD}))
            else:
                self.send(c, 201, '{"Id":"eid"}')
            return
        if route == "/v6.0.0/exec/eid/start" and method == "POST":
            self.handle_exec_start(c, headers, body, trailing)
            return
        if route == "/v6.0.0/exec/eid/json" and method == "GET":
            self.send(c, 200, json.dumps({"Running": False, "ExitCode": 0}))
            return
        if route.endswith("/resize") and "/exec/" in route and method == "POST":
            self.send(c, 200, b"")
            return
        if route.startswith("/v6.0.0/networks/") and route.endswith("/disconnect"):
            net = route[len("/v6.0.0/networks/"):-len("/disconnect")]
            data = json.loads(body)
            self.disconnect_ids.append((net, data.get("Container")))
            self.send(c, 204, b"")
            return
        if route.startswith("/v6.0.0/networks/") and method == "DELETE":
            self.send(c, 204, b"")
            return
        self.send(c, 500, json.dumps({"message": f"unexpected {method} {path}"}))

    def handle_exec_start(self, c, headers, body_json, trailing):
        cmd = self.exec_bodies[-1].get("Cmd", []) if self.exec_bodies else []
        name = cmd[0] if cmd else ""
        if name == "coalesced":
            chunks = [(1, b"first"), (2, b"notice"), (1, b"last")]
            body = b"".join(bytes([channel, 0, 0, 0]) + len(data).to_bytes(4, "big") + data
                            for channel, data in chunks)
            self.send(c, 200, body)
            return
        if name == "truncated-frame":
            self.send(c, 200, b"\x01\0\0\0\0\0\0\x08partial")
            return
        if "upgrade" in headers.get("connection", "").lower():
            c.sendall(b"HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.multiplexed-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n")
            if name.endswith("/lando-container-helper"):
                # `exec-run` ends its command when stdin closes, so a raw close before the EOF frame is a hangup.
                data = b""
                while len(data) < 5 and (chunk := c.recv(5 - len(data))):
                    data += chunk
                c.settimeout(0.2)
                try:
                    hung_up = c.recv(1) == b""
                except TimeoutError:
                    hung_up = False
                self.exec_stdin["supervised"] = (data, hung_up)
                return
            if name == "true":
                time.sleep(0.05)
                diag = b"Error: read unixpacket @->/proc/self/fd/16/attach: read: connection reset by peer\n"
                frame = bytes([2, 0, 0, 0]) + len(diag).to_bytes(4, "big") + diag
                try:
                    c.sendall(frame)
                except OSError:
                    pass
                return
            expected = None
            if name == "head":
                expected = 3
            data = b""
            while True:
                try:
                    chunk = c.recv(8192)
                except OSError:
                    break
                if not chunk:
                    break
                data += chunk
                if name == "cat":
                    frame = bytes([1, 0, 0, 0]) + len(chunk).to_bytes(4, "big") + chunk
                    try:
                        c.sendall(frame)
                    except OSError:
                        break
                if expected is not None and len(data) >= expected:
                    payload = data[:expected]
                    c.sendall(bytes([1, 0, 0, 0]) + len(payload).to_bytes(4, "big") + payload)
                    self.exec_stdin["eid"] = len(payload)
                    return
            self.exec_stdin["eid"] = len(data)
            return
        # non-upgrade app step
        c.sendall(b"HTTP/1.1 200 OK\r\nContent-Type: application/vnd.docker.multipart-stream\r\nConnection: close\r\n\r\n")
        self.exec_stdin["appstep"] = 0

    def interrupt_reply(self, c: socket.socket, stage: str) -> bool:
        """Interrupt once, after the daemon changed state but before its reply."""
        cut = self.cut
        if cut is None or cut[0] != stage:
            return False
        self.cut = None
        self.cut_entered.set()
        if cut[1]:
            self.cut_release.wait(15)
        else:
            self.send(c, 500)
        return True

    def close(self):
        self.stop = True
        self.release_start.set()
        # Wake the accept loop and wait for it: a late accept would otherwise take
        # connections of the next engine, which gets the same descriptor number.
        self.sock.shutdown(socket.SHUT_RDWR)
        self.thread.join()
        self.sock.close()
        self.dir.cleanup()


def run_apply(probe, plan, engine, helper=None, stdin_file=None, *, review=False, docker=False, secret=None):
    with tempfile.NamedTemporaryFile("w", suffix=".json", dir=engine.dir.name, delete=False) as f:
        json.dump(plan, f)
        plan_path = f.name
    args = [str(probe), plan_path, engine.path, "apply"]
    if helper:
        args += [f"--helper-bin={helper}"]
    if docker:
        args.append("--docker")
    env = {**os.environ, "LANDO_PROVIDER_DEV_REVIEW_BUILD_SECRETS": "1" if review else "0"}
    if secret is not None:
        env["LANDO_PROVIDER_DEV_SECRET"] = secret
    return subprocess.run(args, capture_output=True, text=True, timeout=30, env=env)


def run_exec(probe, plan, engine, argv, stdin_text=None, stdin_file=None):
    with tempfile.NamedTemporaryFile("w", suffix=".json", dir=engine.dir.name, delete=False) as f:
        json.dump(plan, f)
        plan_path = f.name
    args = [str(probe), plan_path, engine.path, "exec", "--service=web"]
    if stdin_text is not None:
        args.append(f"--stdin={stdin_text}")
    if stdin_file is not None:
        args.append(f"--stdin-file={stdin_file}")
    args.append("--")
    args.extend(argv)
    return subprocess.run(args, capture_output=True, text=True, timeout=30)


def wire_selection(probe, check):
    for dialect in ("docker", "podman"):
        with tempfile.TemporaryDirectory(dir="/tmp") as root:
            plan = load_plan(root)
            docker = dialect == "docker"
            plan["provider"] = plan["services"]["web"]["provider"] = "docker" if docker else "lando"
            plan["networking"] = {
                "perAppBridge": {"name": "lando-app", "driver": "bridge"},
                "sharedNetworkMembership": {"name": "lando_bridge_wire", "aliases": {"web": ["web.app.internal"]}},
            }
            plan["stores"] = [{"name": "lando-app-data", "scope": "app", "kind": "data"}]
            plan["services"]["web"]["mounts"] = [
                {"type": "volume", "store": "lando-app-data", "target": "/data", "readOnly": False},
            ]
            path = Path(root) / "plan.json"
            path.write_text(json.dumps(plan))
            socket = Path(root) / "e.sock"
            with Engine(str(socket), docker_api="1.48" if docker else None) as engine:
                worker = threading.Thread(target=engine.serve_forever, kwargs={"poll_interval": 0.01})
                worker.start()
                try:
                    flags = ["--docker"] if docker else []
                    cmd = [str(probe), str(path), str(socket)]
                    cold = subprocess.run([*cmd, "apply", *flags], capture_output=True, text=True, timeout=30)
                    warm = subprocess.run([*cmd, "apply", *flags], capture_output=True, text=True, timeout=30)
                    apply_trace = engine.requests.copy()
                    if cold.returncode == warm.returncode == 0:
                        provider = plan["provider"]
                        receipt = Path(plan["identity"]["dataRoot"]) / "plugin-state" / "@lando" / (
                            f"provider-{provider}/applied-plans/app.json"
                        )
                        applied = Path(root) / "applied.json"
                        restart = subprocess.run([*cmd, "restart", *flags], capture_output=True, text=True, timeout=30)
                        applied.write_text(json.dumps(json.loads(receipt.read_text())["data"]))
                        teardown = [str(probe), str(applied), str(socket)]
                        first = subprocess.run([*teardown, "destroy", "--no-volumes", *flags],
                                               capture_output=True, text=True, timeout=30)
                        kept = "lando-app-data" in engine.volumes and not engine.containers
                        again = subprocess.run([*cmd, "apply", *flags], capture_output=True, text=True, timeout=30)
                        applied.write_text(json.dumps(json.loads(receipt.read_text())["data"]))
                        second = subprocess.run([*teardown, "destroy", *flags],
                                                capture_output=True, text=True, timeout=30)
                        check(f"{dialect} restart reuses the container and only destroy deletes data",
                              restart.returncode == first.returncode == again.returncode == second.returncode == 0 and
                              json.loads(restart.stdout)["reused"] == ["web"] and kept and
                              "lando-app-data" not in engine.volumes and not engine.containers,
                              " ".join(run.stderr.strip() for run in (restart, first, again, second)))
                finally:
                    engine.shutdown()
                    worker.join()
            if cold.returncode or warm.returncode or engine.unhandled:
                check(f"{dialect} wire apply and reuse", False,
                      f"{cold.stderr.strip()} {warm.stderr.strip()} {engine.unhandled}")
                continue
            writes = [(row["method"], row["path"].split("/", 2)[2], parse_qs(row["query"]),
                       b64decode(row["bodyBase64"])) for row in apply_trace if row["method"] != "GET"]
            pull_path = "images/create" if docker else "libpod/images/pull"
            pull_query = {"fromImage": ["test/image"], "tag": ["1"]} if docker else {
                "reference": ["test/image:1"], "pullProgress": ["true"],
            }
            creates = [row for row in writes if row[1] == "containers/create"]
            check(f"{dialect} wire apply and reuse",
                  [row[:3] for row in writes if row[1] == pull_path] == [("POST", pull_path, pull_query)] and
                  len(creates) == 1 and creates[0][2] == {"name": ["lando-app--web"]} and
                  json.loads(creates[0][3])["Image"] == "test/image:1" and
                  json.loads(cold.stdout)["created"] == ["web"] and json.loads(warm.stdout)["reused"] == ["web"],
                  str([(method, path, query) for method, path, query, _ in writes]))
            starts = [i for i, row in enumerate(writes) if row[1].endswith("/start")]
            archives = [i for i, row in enumerate(writes) if row[1].endswith("/archive")]
            attachments = [i for i, row in enumerate(writes) if row[1].endswith("/connect")]
            snapshot = b""
            if len(archives) == 1:
                method, _, query, payload = writes[archives[0]]
                if method == "PUT" and query == {"path": ["/etc"]}:
                    with open_tar(fileobj=BytesIO(payload)) as tar:
                        entry = tar.extractfile("lando-service-environment")
                        if entry is not None:
                            snapshot = entry.read()
            if docker:
                shared_id = engine.networks["lando_bridge_wire"]["Id"]
                aliased = bool(attachments) and all(
                    writes[i][1] == f"networks/{shared_id}/connect"
                    and json.loads(writes[i][3]).get("EndpointConfig") == {"Aliases": ["web.app.internal"]}
                    for i in attachments
                )
            else:
                aliased = len(creates) == 1 and json.loads(creates[0][3]).get(
                    "NetworkingConfig", {},
                ).get("EndpointsConfig", {}).get("lando_bridge_wire") == {"Aliases": ["web.app.internal"]}
            check(f"{dialect} wire publishes attachments before first start",
                  len(starts) == len(archives) == 1 and archives[0] < starts[0] and
                  aliased and (attachments[0] < starts[0] if docker else not attachments) and
                  b"LANDO=ON" in snapshot.splitlines() and
                  sum(row[1] == "volumes/create" for row in writes) == 1 and
                  sum(row[1].endswith("networks/create") for row in writes) == 2,
                  str([(method, path) for method, path, _, _ in writes]))
            if docker:
                endpoints = json.loads(creates[0][3]).get("NetworkingConfig", {}).get("EndpointsConfig", {}) if creates else {}
                check("Docker gateway priority uses the daemon-advertised API",
                      any(row["path"] == "/v1.48/containers/create" for row in engine.requests) and
                      endpoints.get("lando-app", {}).get("GwPriority") == 1)
            else:
                networks = [(route, json.loads(body)) for method, route, _, body in writes
                            if method == "POST" and route.endswith("networks/create")]
                check("Podman creates the private metric-50 bridge before the shared default bridge",
                      [(route, {key: value for key, value in body.items() if key not in ("Labels", "labels")})
                       for route, body in networks] == [
                          ("libpod/networks/create", {"name": "lando-app", "driver": "bridge",
                                                      "dns_enabled": True, "options": {"metric": "50"}}),
                          ("networks/create", {"Name": "lando_bridge_wire", "Driver": "bridge"}),
                      ])

    with tempfile.TemporaryDirectory(dir="/tmp") as root:
        plan = load_plan(root)
        parent = plan["services"]["web"]
        parent["artifact"] = {"kind": "build", "context": plan["root"], "specInline": "FROM scratch\n"}
        child = copy.deepcopy(parent)
        child.update(name="worker", provenance={"derivedFrom": "web"}, command=["worker"])
        plan["services"]["worker"] = child
        path = Path(root) / "plan.json"
        path.write_text(json.dumps(plan))
        socket = Path(root) / "e.sock"
        with Engine(str(socket)) as engine:
            worker = threading.Thread(target=engine.serve_forever, kwargs={"poll_interval": 0.01})
            worker.start()
            try:
                run = subprocess.run([str(probe), str(path), str(socket), "apply"],
                                     capture_output=True, text=True, timeout=30)
            finally:
                engine.shutdown()
                worker.join()
        creates = {
            parse_qs(row["query"])["name"][0]: json.loads(b64decode(row["bodyBase64"]))
            for row in engine.requests
            if row["method"] == "POST" and row["path"].endswith("/containers/create")
        }
        check("derived service uses the parent's built image with its own command",
              run.returncode == 0 and not engine.unhandled and
              sum(row["path"].endswith("/build") for row in engine.requests) == 1 and
              creates.keys() == {"lando-app--web", "lando-app--worker"} and
              creates["lando-app--web"]["Image"] == creates["lando-app--worker"]["Image"] and
              creates["lando-app--worker"]["Cmd"] == ["worker"], run.stderr.strip())


def start_order(probe, check):
    """A build step can use every service of the app, so all of them start before the first one runs."""
    with tempfile.TemporaryDirectory(dir="/tmp") as root:
        plan = load_plan(root)
        plan["services"]["web"]["extensions"]["@lando/core/service-features"] = {
            "buildSteps": [{"id": "install", "phase": "app", "command": "true"}],
        }
        plan["services"]["worker"] = {**copy.deepcopy(plan["services"]["web"]), "name": "worker"}
        path = Path(root) / "plan.json"
        path.write_text(json.dumps(plan))
        helper = Path(root) / "helper"
        helper.write_bytes(b"helper")
        socket = Path(root) / "e.sock"
        with Engine(str(socket)) as engine:
            worker = threading.Thread(target=engine.serve_forever, kwargs={"poll_interval": 0.01})
            worker.start()
            try:
                runs = [subprocess.run([str(probe), str(path), str(socket), "apply", f"--helper-bin={helper}"],
                                       capture_output=True, text=True, timeout=30) for _ in range(2)]
            finally:
                engine.shutdown()
                worker.join()
            order = [row["path"].rsplit("/", 1)[1] for row in engine.requests if row["method"] == "POST"
                     and "/containers/" in row["path"] and row["path"].endswith(("/start", "/exec"))]
        check("every service starts before an app build step runs, and a warm start repeats none",
              [run.returncode for run in runs] == [0, 0] and order == ["start", "start", "exec", "exec"],
              f"{order} {runs[0].stderr.strip()[:300]}")


def dependency_job(probe, check):
    """A job that installs dependencies runs when a service that uses them starts, not on every warm start."""
    with tempfile.TemporaryDirectory(dir="/tmp") as root:
        plan = load_plan(root)
        web = plan["services"]["web"]
        job = {**copy.deepcopy(web), "name": "env"}
        job["extensions"]["@lando/core/dependency-environment"] = {"kind": "python", "consumers": ["web"]}
        web["dependsOn"] = [{"service": "env", "condition": "service_completed_successfully", "required": True}]
        plan["services"]["env"] = job
        path = Path(root) / "plan.json"
        path.write_text(json.dumps(plan))
        applied = Path(plan["identity"]["dataRoot"]) / "plugin-state/@lando/provider-lando/applied-plans/app.json"
        socket = Path(root) / "e.sock"
        with Engine(str(socket), frozenset({"env"})) as engine:
            worker = threading.Thread(target=engine.serve_forever, kwargs={"poll_interval": 0.01})
            worker.start()
            seen, errors = [], []
            try:
                for action in ("apply", "apply", "restart", "stop"):
                    before = len(engine.requests)
                    source = path
                    if action == "stop":
                        source = Path(root) / "applied.json"
                        source.write_text(json.dumps(json.loads(applied.read_text())["data"]))
                    run = subprocess.run([str(probe), str(source), str(socket), action],
                                         capture_output=True, text=True, timeout=30)
                    errors.append(run.stderr.strip()[-200:] if run.returncode else "")
                    names = {row["Id"]: name.rsplit("--", 1)[1] for name, row in engine.containers.items()}
                    seen.append([f"{row['path'].rsplit('/', 1)[1]} {names.get(row['path'].split('/')[-2])}"
                                 for row in engine.requests[before:]
                                 if row["method"] == "POST" and row["path"].endswith(("/start", "/stop"))])
            finally:
                engine.shutdown()
                worker.join()
        starts, stops = ["start env", "start web"], ["stop web", "stop env"]
        check("a dependency job runs only when its consumer starts, and stops with it",
              seen == [starts, [], [*stops, *starts], stops], f"{seen} {errors}")


def healthcheck_wait(probe, check):
    """A start asks a service's own healthcheck instead of waiting for the engine's next interval."""
    with tempfile.TemporaryDirectory(dir="/tmp") as root:
        plan = load_plan(root)
        plan["services"]["web"]["healthcheck"] = {
            "kind": "command", "command": ["probe-me"], "intervalSeconds": 60, "timeoutSeconds": 5, "retries": 3,
            "startPeriodSeconds": 60,
        }
        path = Path(root) / "plan.json"
        path.write_text(json.dumps(plan))
        socket = Path(root) / "e.sock"
        with Engine(str(socket)) as engine:
            thread = threading.Thread(target=engine.serve_forever, kwargs={"poll_interval": 0.01})
            thread.start()
            try:
                run = subprocess.run([str(probe), str(path), str(socket), "apply"], capture_output=True, text=True, timeout=30)
            finally:
                engine.shutdown()
                thread.join()
            asked = [json.loads(b64decode(row["bodyBase64"]))["Cmd"] for row in engine.requests if row["path"].endswith("/exec")]
        check("a start runs the service's healthcheck itself", run.returncode == 0 and asked == [["probe-me"]],
              f"{asked} {run.stderr.strip()[-300:]}")


class BuildingEngine(Engine):
    """An engine whose build steps write a file, as an install step does."""

    def __init__(self, socket_path, built):
        super().__init__(socket_path)
        self.built = built

    def dispatch(self, method, path, query, raw):
        if path.startswith("/exec/") and path.endswith("/start"):
            self.built.write_text("built")
        return super().dispatch(method, path, query, raw)


def derived_service(probe, check):
    """A service made from another one starts after that one's build steps, so it can mount what they write."""
    with tempfile.TemporaryDirectory(dir="/tmp") as root:
        plan = load_plan(root)
        built = Path(root) / "built"
        web = plan["services"]["web"]
        web["environment"]["TOKEN"] = {"_tag": "SecretRef", "reference": "secret://env/TOKEN"}
        plan["services"]["worker"] = {
            **copy.deepcopy(web), "name": "worker", "provenance": {"derivedFrom": "web"},
            "mounts": [{"type": "bind", "source": str(built), "target": "/built", "readOnly": True, "realization": "passthrough",
                        "createHostPath": False}],
        }
        web["extensions"]["@lando/core/service-features"] = {
            "buildSteps": [{"id": "install", "phase": "app", "command": "true"}],
        }
        path = Path(root) / "plan.json"
        path.write_text(json.dumps(plan))
        helper = Path(root) / "helper"
        helper.write_bytes(b"helper")
        socket = Path(root) / "e.sock"
        with BuildingEngine(str(socket), built) as engine:
            thread = threading.Thread(target=engine.serve_forever, kwargs={"poll_interval": 0.01})
            thread.start()
            try:
                run = subprocess.run([str(probe), str(path), str(socket), "apply", f"--helper-bin={helper}"],
                                     capture_output=True, text=True, timeout=30,
                                     env={**os.environ, "LANDO_PROVIDER_DEV_SECRET": "synthetic-token"})
            finally:
                engine.shutdown()
                thread.join()
            order = [row["path"].rsplit("/", 1)[1] for row in engine.requests if row["method"] == "POST"
                     and "/containers/" in row["path"] and row["path"].endswith(("/start", "/exec"))]
            told = {name.rsplit("--", 1)[1]: "TOKEN=synthetic-token" in row["Config"].get("Env", [])
                    for name, row in engine.containers.items()}
        check("a derived service starts after its source's build steps, and each gets its secrets",
              run.returncode == 0 and order == ["start", "exec", "start"] and told == {"web": True, "worker": True},
              f"{order} {told} {run.stderr.strip()[-300:]}")


def main():
    blood = NATIVE / ".local/blood/blood"
    if not blood.exists():
        print("missing .local/blood/blood; run setup.sh first", file=sys.stderr)
        return 2
    build = tempfile.TemporaryDirectory(dir="/tmp")
    probe = Path(build.name) / "provider_dev"
    subprocess.run([str(blood), "--frozen", "build", "provider_dev.main", "--release", "-o", str(probe)],
                   cwd=NATIVE, check=True)
    subprocess.run([sys.executable, "-B", HERE / "test_build_inputs.py", probe], cwd=NATIVE, check=True)
    app_root = tempfile.mkdtemp(dir="/tmp")
    passed = failed = 0

    def check(name, ok, detail=""):
        nonlocal passed, failed
        if ok:
            passed += 1
            print(f"PASS {name} {detail}".rstrip())
        else:
            failed += 1
            print(f"FAIL {name} {detail}".rstrip())

    # 1. exec stdin: echo, larger than one socket buffer, half-close, process exit without reading
    plan = load_plan(app_root)
    engine = FakeEngine(plan, "exec")
    try:
        res = run_exec(probe, plan, engine, ["cat"], stdin_text="hello")
        out = json.loads(res.stdout) if res.stdout.strip().startswith("{") else {}
        check("exec stdin cat echoes", res.returncode == 0 and out.get("stdout") == "hello" and out.get("exitCode") == 0,
              f"rc={res.returncode} out={res.stdout.strip()[:120]} err={res.stderr.strip()[:120]}")
        big = os.path.join(engine.dir.name, "big.txt")
        payload = ("abcdefgh" * 50000)  # 400000 bytes
        Path(big).write_text(payload)
        res = run_exec(probe, plan, engine, ["cat"], stdin_file=big)
        out = json.loads(res.stdout) if res.stdout.strip().startswith("{") else {}
        check("exec large stdin streams both ways",
              res.returncode == 0 and len(out.get("stdout", "")) == len(payload) and out.get("stdout") == payload,
              f"rc={res.returncode} len={len(out.get('stdout',''))} err={res.stderr.strip()[:120]}")
        res = run_exec(probe, plan, engine, ["head"], stdin_text="hello world")
        out = json.loads(res.stdout) if res.stdout.strip().startswith("{") else {}
        check("exec half-close keeps output", res.returncode == 0 and out.get("stdout") == "hel" and out.get("exitCode") == 0,
              f"rc={res.returncode} out={res.stdout.strip()[:120]} err={res.stderr.strip()[:120]}")
        res = run_exec(probe, plan, engine, ["true"], stdin_file=big)
        out = json.loads(res.stdout) if res.stdout.strip().startswith("{") else {}
        check("exec command exiting without reading stdin",
              res.returncode == 0 and out.get("exitCode") == 0 and out.get("stdout") == "" and out.get("stderr") == "",
              f"rc={res.returncode} out={res.stdout.strip()[:180]} err={res.stderr.strip()[:120]}")
        res = run_exec(probe, plan, engine, ["coalesced"])
        out = json.loads(res.stdout) if res.stdout.strip().startswith("{") else {}
        check("exec retains every frame in one network read",
              res.returncode == 0 and out.get("stdout") == "firstlast" and out.get("stderr") == "notice",
              f"rc={res.returncode} out={res.stdout.strip()[:180]}")
        res = run_exec(probe, plan, engine, ["truncated-frame"])
        check("exec cannot report success at EOF inside a frame",
              res.returncode == 1 and "exec.read" in res.stderr,
              f"rc={res.returncode} err={res.stderr.strip()[:120]}")
    finally:
        engine.close()

    for operation in ("pull", "build"):
        for result in ("http", "frame"):
            with tempfile.TemporaryDirectory(dir="/tmp") as root:
                plan = load_plan(root)
                if operation == "build":
                    plan["services"]["web"]["extensions"]["@lando/core/service-features"] = {
                        "buildSteps": [{"id": "artifact:1", "phase": "build", "command": ["true"]}],
                    }
                engine = FakeEngine(plan, f"{operation}-{result}")
                try:
                    res = run_apply(probe, plan, engine)
                    check(f"image {operation} {result} failure excludes the daemon payload",
                          res.returncode == 1 and f"image.{operation}" in res.stderr and
                          DAEMON_PAYLOAD not in res.stdout + res.stderr,
                          f"rc={res.returncode}")
                    if operation == "pull":
                        check(f"image pull {result} identifies the rate limit and requested image",
                              "rate limit" in res.stderr and "test/image:1" in res.stderr,
                              f"rc={res.returncode} err={res.stderr.strip()[:180]}")
                finally:
                    engine.close()

    # Exercise actual trust admission and verify refusal happens before the engine sees a build.
    for alias in ("direct", "symlink", "hardlink", "ignored"):
        with tempfile.TemporaryDirectory(dir="/tmp") as root:
            plan = load_plan(root)
            project = Path(plan["root"])
            context = project / "context"
            context.mkdir()
            (context / "Dockerfile").write_text("FROM scratch\nCOPY . /\n")
            source = (context if alias in ("direct", "ignored") else project) / "fixture.txt"
            source.write_bytes(b"synthetic-build-secret")
            if alias == "symlink":
                (context / "fixture.txt").symlink_to(source)
            if alias == "hardlink":
                (context / "fixture.txt").hardlink_to(source)
            if alias == "ignored":
                (context / ".dockerignore").write_text("fixture.txt\n")
            (project / ".lando.yml").write_text(
                "name: app\n"
                "services: {web: {type: lando, build: {context: ./context, secrets: [fixture]}}}\n"
                f"secrets: {{fixture: {{file: ./{source.relative_to(project)}}}}}\n"
            )
            service = plan["services"]["web"]
            service["artifact"] = {"kind": "build", "context": str(context), "spec": "Dockerfile"}
            service["buildSecrets"] = [{
                "name": "fixture", "id": "fixture", "uid": 0, "gid": 0, "mode": 384,
                "source": {"kind": "file", "path": str(source), "relativeTo": "app"},
            }]
            engine = FakeEngine(plan, "build-frame")
            try:
                if alias == "direct":
                    missing = run_apply(probe, plan, engine)
                    check("a decoded plan cannot authorize a build secret",
                          missing.returncode == 1 and
                          not any(method == "POST" for method, _, _ in engine.requests) and
                          "fixture" in missing.stderr and "reviewed access" in missing.stderr)
                res = run_apply(probe, plan, engine, review=True)
                builds = [(path, body) for method, path, body in engine.requests
                          if method == "POST" and path.startswith("/v6.0.0/build?")]
                if alias == "ignored":
                    check("ignored source is delivered only as a Podman build secret",
                          res.returncode == 1 and len(builds) == 1 and
                          "secrets=" in builds[0][0] and "nocache=true" in builds[0][0] and
                          b".lando-secret-" in builds[0][1] and
                          builds[0][1].count(b"synthetic-build-secret") == 1 and
                          "synthetic-build-secret" not in res.stdout + res.stderr,
                          res.stderr.strip())
                else:
                    check(f"refuse build secret context {alias} before upload",
                          res.returncode == 1 and not builds and
                          "fixture.txt" in res.stderr and ".dockerignore" in res.stderr,
                          res.stderr.strip())
            finally:
                engine.close()

    with tempfile.TemporaryDirectory(dir="/tmp") as root:
        plan = load_plan(root)
        project = Path(plan["root"])
        plan["services"]["web"]["artifact"] = {
            "kind": "build", "context": str(project), "specInline": "FROM scratch\n",
        }
        engine = FakeEngine(plan, "build-cancel")
        plan_file = Path(engine.dir.name) / "build-cancel.plan"
        plan_file.write_text(json.dumps(plan))
        with subprocess.Popen([str(probe), str(plan_file), engine.path, "prepare"],
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as child:
            try:
                entered = engine.start_entered.wait(5)
                child.terminate()
                _, stderr = child.communicate(timeout=5)
                check("cancelling image preparation does not mutate containers",
                      entered and child.returncode == 130 and
                      not any("/containers/" in path and method != "GET"
                              for method, path, _ in engine.requests),
                      stderr.strip())
            finally:
                if child.poll() is None:
                    child.kill()
                engine.close()

    for digest in (None, DOCKER_TEST_DIGEST):
        with tempfile.TemporaryDirectory(dir="/tmp") as root:
            plan = load_plan(root)
            plan["provider"] = plan["services"]["web"]["provider"] = "docker"
            if digest is not None:
                plan["services"]["web"]["artifact"]["digest"] = digest
            minimum = "1.43" if digest is None else "1.44"
            engine = FakeEngine(plan, "docker", docker_minimum=minimum)
            try:
                desired = Path(root) / "plan.json"
                desired.write_text(json.dumps(plan))
                preparing = subprocess.run([str(probe), str(desired), engine.path, "prepare", "--docker"],
                                           capture_output=True, text=True, timeout=30)
                source = "tag" if digest is None else "digest"
                preferred = ["/v1.43/info"]
                initial_reads = preferred if digest is None else [*preferred, "/v1.44/info"]
                check(f"prepare pulls Docker image by {source} before creating app resources",
                      preparing.returncode == 0 and engine.docker_image and
                      engine.created_labels is None and not engine.networks and
                      [path for _, path, _ in engine.requests[:len(initial_reads)]] == initial_reads,
                      f"{preparing.stderr.strip()} {engine.requests[:len(initial_reads)]}")
                first = run_apply(probe, plan, engine, docker=True)
                warm = run_apply(probe, plan, engine, docker=True)
                pulls = [path for method, path, _ in engine.requests
                         if method == "POST" and path.startswith(f"/v{minimum}/images/create?")]
                creates = [path for method, path, _ in engine.requests
                           if method == "POST" and path.startswith(f"/v{minimum}/containers/create?")]
                check(f"Docker pulls by {source}, then reuses the same container",
                      first.returncode == warm.returncode == 0 and
                      json.loads(first.stdout)["created"] == ["web"] and
                      json.loads(warm.stdout)["reused"] == ["web"] and
                      len(pulls) == len(creates) == 1 and
                      all(path.startswith(f"/v{minimum}/") for _, path, _ in engine.requests
                          if path != "/v1.43/info"),
                      f"first={first.stderr.strip()} warm={warm.stderr.strip()}")
            finally:
                engine.close()

    for mapping, expected_namespace in (("userns-keep-id", "keep-id:uid=1801,gid=1802"), ("image-renumber", None)):
        with tempfile.TemporaryDirectory(dir="/tmp") as root:
            plan = load_plan(root)
            service = plan["services"]["web"]
            plan["provider"] = service["provider"] = "docker"
            service["projectUser"] = {"name": "project", "uid": 1801, "gid": 1802}
            service["processUser"] = {"source": "project-user", "user": "1801:1802"}
            service["extensions"]["@lando/core/project-user-mapping"] = mapping
            engine = FakeEngine(plan, "docker")
            try:
                result = run_apply(probe, plan, engine, docker=True)
                creates = [json.loads(body) for method, path, body in engine.requests
                           if method == "POST" and "/containers/create?" in path]
                check(f"Docker lowers the planned {mapping} project user",
                      result.returncode == 0 and len(creates) == 1 and creates[0]["User"] == "1801:1802" and
                      creates[0]["HostConfig"].get("UsernsMode") == expected_namespace, result.stderr.strip())
            finally:
                engine.close()

    start_order(probe, check)
    dependency_job(probe, check)
    derived_service(probe, check)
    healthcheck_wait(probe, check)

    # 2. object app-step form runs and unsupported form fails before any request
    plan = load_plan(app_root)
    plan["services"]["web"]["extensions"]["@lando/core/service-features"] = {"buildSteps": [{
        "id": "authored-app:1", "phase": "app",
        "command": {"command": ["sh", "-c", "echo hi"], "cwd": "/work", "env": {"A": "B"}, "stdin": "ignore"},
    }]}
    engine = FakeEngine(plan, "apply")
    try:
        helper = Path(engine.dir.name) / "helper"
        helper.write_bytes(b"helper")
        res = run_apply(probe, plan, engine, helper=helper)
        created = next((json.loads(body) for m, p, body in engine.requests if p.endswith("/exec") and m == "POST"), None)
        command = created.get("Cmd", []) if created else []
        digest = hashlib.sha256(b"helper").hexdigest()
        check("app build step runs under the helper with cwd/env and an open stdin",
              res.returncode == 0 and created is not None and
              command[:3] == [f"/run/lando/helper/{digest}/lando-container-helper", "exec-run", "--nonce"] and
              re.fullmatch("[0-9a-f]{32}", command[3]) is not None and
              command[4:] == ["--umask-if-zero", "0022", "--", "sh", "-c", "echo hi"] and
              created.get("AttachStdin") is True and engine.exec_stdin.get("supervised") == (b"\x01\0\0\0\0", False)
              and created.get("WorkingDir") == "/work" and "A=B" in created.get("Env", []),
              f"rc={res.returncode} exec={created} stdin={engine.exec_stdin} err={res.stderr.strip()[:160]}")
    finally:
        engine.close()
    plan = load_plan(app_root)
    plan["services"]["web"]["extensions"]["@lando/core/service-features"] = {"buildSteps": [{
        "id": "bad-app:1", "phase": "app", "command": {"command": ["sh", "-c", "true"], "tty": True},
    }]}
    engine = FakeEngine(plan, "apply")
    try:
        res = run_apply(probe, plan, engine)
        mutating = [p for _, p, _ in engine.requests if "/info" not in p]
        check("unsupported app build step refused before mutation",
              res.returncode != 0 and "bad-app:1" in res.stderr and not mutating,
              f"rc={res.returncode} err={res.stderr.strip()[:160]} requests={len(engine.requests)}")
    finally:
        engine.close()

    # 3. strict bind missing source refused before mutation
    plan = load_plan(app_root)
    missing = os.path.join(app_root, "missing-cert.pem")
    plan["services"]["web"]["mounts"] = [{
        "type": "bind", "source": missing, "target": "/etc/lando/certs/local-ca.pem",
        "readOnly": True, "createHostPath": False, "realization": "passthrough",
    }]
    engine = FakeEngine(plan, "apply")
    try:
        res = run_apply(probe, plan, engine)
        mutating = [p for _, p, _ in engine.requests if "/info" not in p]
        check("strict bind missing source refused before mutation",
              res.returncode != 0 and missing in res.stderr and not mutating and not os.path.exists(missing),
              f"rc={res.returncode} err={res.stderr.strip()[:180]} requests={len(engine.requests)}")
    finally:
        engine.close()

    # 4. removal disconnects only the global app's container from the app network
    plan = load_plan(app_root)
    plan["networking"] = {"perAppBridge": {"name": "lando-app", "driver": "bridge"}}
    engine = FakeEngine(plan, "remove")
    engine.networks["lando-app"] = {
        "Id": "appnetid", "Name": "lando-app", "Driver": "bridge",
        "Labels": {
            "dev.lando.app": "app", "dev.lando.app-root": plan["root"],
            "dev.lando.data-root": plan["identity"]["dataRoot"],
            "dev.lando.owner": plan["identity"]["ownerKey"], "dev.lando.provider": plan["provider"],
        },
    }
    try:
        with tempfile.NamedTemporaryFile("w", suffix=".json", dir=engine.dir.name, delete=False) as f:
            json.dump(plan, f)
            plan_path = f.name
        res = subprocess.run([str(probe), plan_path, engine.path, "remove"], capture_output=True, text=True, timeout=30)
        disconnected = [c for _, c in engine.disconnect_ids]
        check("remove disconnects only global container before network delete",
              res.returncode == 0 and disconnected == ["globalcid"] and "othercid" not in disconnected
              and any(m == "DELETE" and p.endswith("/networks/appnetid") for m, p, _ in engine.requests),
              f"rc={res.returncode} disconnects={engine.disconnect_ids} err={res.stderr.strip()[:160]}")
    finally:
        engine.close()

    # 5. observe lists owned containers without a desired-plan inspect by name
    plan = load_plan(app_root)
    engine = FakeEngine(plan, "observe")
    try:
        with tempfile.NamedTemporaryFile("w", suffix=".json", dir=engine.dir.name, delete=False) as f:
            json.dump(plan, f)
            plan_path = f.name
        res = subprocess.run([str(probe), plan_path, engine.path, "observe"],
                             capture_output=True, text=True, timeout=30)
        out = json.loads(res.stdout) if res.stdout.strip().startswith("{") else {}
        services = out.get("services") or []
        check("observe lists labeled containers without desired plan lookup",
              res.returncode == 0 and services and services[0].get("containerId") == "cid"
              and services[0].get("service") == "web" and services[0].get("running") is True,
              f"rc={res.returncode} out={res.stdout.strip()[:180]} err={res.stderr.strip()[:120]}")
    finally:
        engine.close()

    with tempfile.TemporaryDirectory(dir="/tmp") as root:
        plan = load_plan(root)
        engine = FakeEngine(plan, "resume")
        try:
            plan_path = Path(root) / "plan.json"
            plan_path.write_text(json.dumps(plan))
            args = [str(probe), str(plan_path), engine.path]
            with subprocess.Popen([*args, "apply"], stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
                at_start = engine.start_entered.wait(10)
                proc.kill()
                proc.communicate(timeout=5)
            # The first request did not start the container; allow retry to do so.
            engine.scenario = "helper"
            engine.release_start.set()
            retry = subprocess.run([*args, "apply"], capture_output=True, text=True, timeout=30)
            outcome = json.loads(retry.stdout) if retry.returncode == 0 else {}
            check("SIGKILL before first start replaces the unstarted container",
                  at_start and outcome.get("created") == ["web"] and outcome.get("started") == ["web"]
                  and sum("/containers/create" in path for _, path, _ in engine.requests) == 2
                  and any(method == "DELETE" for method, _, _ in engine.requests),
                  f"rc={retry.returncode} outcome={outcome} err={retry.stderr.strip()[:120]}")
            cases = ((False, True, []), (True, False, []), (True, True, ["/v6.0.0/containers/cid/restart"]))
            for running, owned, expected in cases:
                engine.running = running
                engine.created_labels["dev.lando.app-root"] = plan["root"] if owned else plan["root"] + "-foreign"
                offset = len(engine.requests)
                res = subprocess.run([*args, "restart-running", "--service=web"],
                                     capture_output=True, text=True, timeout=30)
                mutations = [path for method, path, _ in engine.requests[offset:] if method == "POST"]
                check(f"restart-running running={running} owned={owned}",
                      res.returncode == 0 and json.loads(res.stdout).get("restarted") == bool(expected)
                      and mutations == expected, f"rc={res.returncode} mutations={mutations}")
        finally:
            engine.close()

    for stage in ("create", "archive", "start"):
        for kill in (False, True):
            with tempfile.TemporaryDirectory(dir="/tmp") as root:
                plan = load_plan(root)
                engine = FakeEngine(plan, "interrupted")
                try:
                    plan_path = Path(root) / "plan.json"
                    plan_path.write_text(json.dumps(plan))
                    args = [str(probe), str(plan_path), engine.path]
                    engine.cut = (stage, kill)
                    with subprocess.Popen([*args, "apply"], stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
                        reached = engine.cut_entered.wait(10)
                        if kill:
                            proc.kill()
                        proc.communicate(timeout=10)
                    engine.cut_release.set()
                    kept = engine.created_labels is not None
                    retry = subprocess.run([*args, "apply"], capture_output=True, text=True, timeout=30)
                    ready = engine.running and engine.seeded
                    # Start can only be requested after upload was acknowledged.
                    expected_id = "cid-1" if stage == "start" else "cid-2"
                    final_id = engine.container_id
                    destroy = subprocess.run([*args, "remove"], capture_output=True, text=True, timeout=30)
                    check(f"{'SIGKILL' if kill else 'failure'} after {stage} recovers and destroys",
                          reached and proc.returncode == (-9 if kill else 1)
                          and kept
                          and retry.returncode == destroy.returncode == 0 and ready
                          and final_id == expected_id and engine.created_labels is None,
                          f"kept={kept} ready={ready} id={final_id} retry={retry.stderr} destroy={destroy.stderr}")
                finally:
                    engine.cut_release.set()
                    engine.close()

    with tempfile.TemporaryDirectory(dir="/tmp") as root:
        plan = load_plan(root)
        plan["services"]["web"]["environment"]["UNRESOLVED"] = {
            "_tag": "SecretRef", "reference": "secret://env/UNRESOLVED",
        }
        engine = FakeEngine(plan)
        try:
            res = run_apply(probe, plan, engine)
            check("unresolved environment refuses apply before mutation",
                  res.returncode == 1 and "unresolved environment" in res.stderr and
                  all(method == "GET" for method, _, _ in engine.requests)
                  and not [path for path in Path(plan["identity"]["dataRoot"]).rglob("*") if not path.is_dir()],
                  f"rc={res.returncode} err={res.stderr.strip()[:140]}")
        finally:
            engine.close()

    with tempfile.TemporaryDirectory(dir="/tmp") as root:
        plan = load_plan(root)
        engine = FakeEngine(plan, "helper")
        try:
            first = run_apply(probe, plan, engine)
            offset = len(engine.requests)
            plan["services"]["web"]["environment"]["UNRESOLVED"] = {
                "_tag": "SecretRef", "reference": "secret://env/UNRESOLVED",
            }
            changed = run_apply(probe, plan, engine)
            writes = [(method, path) for method, path, _ in engine.requests[offset:] if method != "GET"]
            check("a replacement without its secret value leaves the running container",
                  first.returncode == 0 and changed.returncode == 1 and writes == [] and engine.running,
                  f"first={first.returncode} changed={changed.returncode} writes={writes} err={changed.stderr.strip()[:200]}")
            # The probe hands over plain secrets only, so this delivery lacks the composed value.
            plan["services"]["web"]["environment"]["COMPOSED"] = {
                "_tag": "BoundText", "parts": ["token ", {"reference": "secret://env/UNRESOLVED", "encoding": "raw"}],
            }
            offset = len(engine.requests)
            partial = run_apply(probe, plan, engine, secret="synthetic-token")
            writes = [(method, path) for method, path, _ in engine.requests[offset:] if method != "GET"]
            check("a delivery that lacks one value is refused while the container still runs",
                  partial.returncode == 1 and "COMPOSED requires binding resolution" in partial.stderr
                  and writes == [] and engine.running,
                  f"rc={partial.returncode} writes={writes} err={partial.stderr.strip()[:200]}")
        finally:
            engine.close()

    plan = load_plan(app_root)
    engine = FakeEngine(plan, "observe-foreign")
    try:
        plan_path = Path(engine.dir.name) / "plan.json"
        plan_path.write_text(json.dumps(plan))
        res = subprocess.run([str(probe), str(plan_path), engine.path, "observe"],
                             capture_output=True, text=True, timeout=30)
        check("observe excludes an inspect that no longer matches the listed app scope",
              res.returncode == 0 and json.loads(res.stdout).get("services") == [])
    finally:
        engine.close()

    engine = FakeEngine(plan, "exec-refused")
    try:
        res = run_exec(probe, plan, engine, ["true"])
        check("exec reports an HTTP failure without the daemon payload",
              res.returncode == 1 and "exec.create" in res.stderr and "403" in res.stderr
              and DAEMON_PAYLOAD not in res.stdout + res.stderr)
    finally:
        engine.close()

    with tempfile.TemporaryDirectory(dir="/tmp") as root:
        plan = load_plan(root)
        engine = FakeEngine(plan, "helper")
        try:
            helper = Path(root) / "helper"
            helper.write_bytes(b"first helper")
            first = run_apply(probe, plan, engine, helper=helper)
            helper.write_bytes(b"second helper")
            second = run_apply(probe, plan, engine, helper=helper)
            arch = Path(root) / ".cache/lando/tool-downloads/container-helper/linux-x64"
            create = next(json.loads(body) for _, path, body in engine.requests if "/containers/create" in path)
            bind_sources = {binding.split(":", 1)[0] for binding in create["HostConfig"]["Binds"]}
            check("helper upgrade preserves the architecture bind and container",
                  first.returncode == second.returncode == 0
                  and json.loads(second.stdout).get("reused") == ["web"]
                  and create["Labels"]["dev.lando.helper-source"] == str(arch)
                  and {str(arch), str(arch / "shims/lando-create-project")} <= bind_sources
                  and (arch / "engines/lando-container-helper").read_bytes() == b"second helper",
                  f"first={first.returncode} second={second.returncode} err={second.stderr.strip()[:120]}")
        finally:
            engine.close()

    # 6. cancelled apply removes containers it created
    plan = load_plan(app_root)
    engine = FakeEngine(plan, "cancel")
    try:
        with tempfile.NamedTemporaryFile("w", suffix=".json", dir=engine.dir.name, delete=False) as f:
            json.dump(plan, f)
            plan_path = f.name
        proc = subprocess.Popen([str(probe), plan_path, engine.path, "apply"],
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        deadline = time.time() + 10
        created = False
        while time.time() < deadline:
            with engine.lock:
                created = any("/containers/create" in p for _, p, _ in engine.requests)
            if created:
                break
            time.sleep(0.05)
        if created:
            proc.send_signal(2)  # SIGINT
            try:
                proc.wait(timeout=15)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)
        else:
            proc.kill()
            proc.wait(timeout=5)
        with engine.lock:
            deleted = [p for m, p, _ in engine.requests if m == "DELETE" and "/containers/" in p]
        check("cancelled apply rolls back created containers",
              created and proc.returncode == 130 and any("cid" in p for p in deleted),
              f"created={created} rc={proc.returncode} deleted={deleted} err={(proc.stderr.read() if proc.stderr else '')[:160]}")
    finally:
        engine.close()

    if sys.platform == "linux":
        run_managed_checks(probe, load_plan, check)
    if sys.argv[1:] == ["--with-request-selection"]:
        wire_selection(probe, check)
    build.cleanup()
    print(f"provider runtime process tests: {passed} passed, {failed} failed")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
