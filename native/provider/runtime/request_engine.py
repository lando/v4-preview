# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
# No container engine or outbound client is used.
"""A recording Unix HTTP socket with isolated resource state."""

from base64 import b64encode
from hashlib import sha256
from http.server import BaseHTTPRequestHandler
from socketserver import ThreadingMixIn, UnixStreamServer
from threading import Lock
from typing import NamedTuple
from urllib.parse import parse_qs, unquote, urlsplit
import json
import re


class Reply(NamedTuple):
    status: int
    body: bytes


def response(status: int, value: object = None) -> Reply:
    return Reply(status, b"" if value is None else json.dumps(value).encode())


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, _format: str, *args: str) -> None:
        return

    def body(self) -> bytes:
        if self.headers.get("Transfer-Encoding") != "chunked":
            return self.rfile.read(int(self.headers.get("Content-Length", "0")))
        chunks: list[bytes] = []
        while header := self.rfile.readline():
            n = int(header.split(b";", 1)[0], 16)
            if n == 0:
                while self.rfile.readline().strip():
                    continue
                break
            chunks.append(self.rfile.read(n))
            if self.rfile.read(2) != b"\r\n":
                raise ConnectionError("Incomplete request body")
        return b"".join(chunks)

    def exchange(self) -> None:
        body = self.body()
        assert isinstance(self.server, Engine)
        reply = self.server.request(self.command, self.path, body)
        self.send_response(reply.status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(reply.body)))
        self.send_header("Connection", "close")
        try:
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(reply.body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    do_GET = do_POST = do_PUT = do_DELETE = do_HEAD = exchange


class Engine(ThreadingMixIn, UnixStreamServer):
    """Resource mutations and traces are sequenced under one lock."""

    daemon_threads = True

    def __init__(self, socket_path: str, completion_services: frozenset[str] = frozenset()) -> None:
        super().__init__(socket_path, Handler)
        self.lock = Lock()
        self.requests: list[dict[str, str]] = []
        self.unhandled: list[str] = []
        self.networks: dict = {}
        self.volumes: dict = {}
        self.images: dict = {}
        self.containers: dict = {}
        self.execs: set[str] = set()
        self.completion_services = completion_services

    def request(self, method: str, target: str, raw: bytes) -> Reply:
        url = urlsplit(target)
        with self.lock:
            self.requests.append({"method": method, "path": url.path, "query": url.query,
                                  "bodyBase64": b64encode(raw).decode()})
            path = unquote(re.sub(r"^/v\d+(?:\.\d+)+", "", url.path))
            query = parse_qs(url.query, keep_blank_values=True)
            reply = self.dispatch(method, path, query, raw)
            if reply is None:
                self.unhandled.append(f"{method} {target}")
                return response(501, {"message": f"Unhandled fixture request {method} {path}"})
            return reply

    def dispatch(self, method: str, path: str, query: dict[str, list[str]], raw: bytes) -> Reply | None:
        def get(key: str, fallback: str = "") -> str:
            return query.get(key, [fallback])[0]

        body = json.loads(raw) if raw.startswith(b"{") else {}
        libpod = path.startswith("/libpod/")
        path = path.removeprefix("/libpod")
        if path == "/_ping":
            return Reply(200, b"OK")
        if path == "/version":
            return response(200, {"Version": "27.5.1", "ApiVersion": "1.44", "MinAPIVersion": "1.24"})
        if path == "/info":
            return response(200, {
                "ID": "recording-engine", "Name": "recorder", "DockerRootDir": "/engine",
                "ServerVersion": "27.5.1", "OSType": "linux", "Architecture": "x86_64",
                "host": {"hostname": "recorder", "arch": "amd64", "os": "linux"},
                "store": {"graphRoot": "/engine"},
                "version": {"Version": "6.0.0", "APIVersion": "6.0.0"},
            })
        if path in ("/networks/create", "/volumes/create") and method == "POST":
            name = body.get("Name", body.get("name"))
            row = {"Id": sha256(name.encode()).hexdigest(), "Name": name, "Driver": "bridge",
                   "Labels": body.get("Labels", body.get("labels", {})), "Containers": {}}
            inventory = self.networks if path.startswith("/networks") else self.volumes
            inventory[name] = row
            return response(201, row)
        if path in ("/networks", "/networks/json"):
            return response(200, list(self.networks.values()))
        if path in ("/volumes", "/volumes/json"):
            return response(200, {"Volumes": list(self.volumes.values())})
        if path.startswith(("/networks/", "/volumes/")):
            _, kind, name = path.split("/", 2)
            name, _, action = name.partition("/")
            inventory = self.networks if kind == "networks" else self.volumes
            row = inventory.get(name) or next((x for x in inventory.values() if x["Id"] == name), None)
            if row is None:
                return response(404, {"message": "No such resource"})
            if method == "DELETE":
                del inventory[row["Name"]]
                return response(204)
            if action in ("connect", "disconnect"):
                return response(200)
            return response(200, row)
        if path in ("/images/pull", "/images/create", "/build") and method == "POST":
            reference = get("reference") or get("t") or get("fromImage")
            if get("tag"):
                reference += ("@" if get("tag").startswith("sha256:") else ":") + get("tag")
            label = json.loads(get("labels", "{}"))
            identifier = "sha256:" + sha256(raw if path == "/build" else reference.encode()).hexdigest()
            image = {"Id": identifier, "Config": {"Labels": label, "User": "", "Entrypoint": None},
                     "RepoTags": [reference] if reference else [], "RepoDigests": []}
            self.images[reference or identifier] = image
            if path == "/build":
                return Reply(200, json.dumps({"aux": {"ID": identifier}}).encode() + b"\n")
            return Reply(200, b'{"status":"Complete"}\n')
        if path.startswith("/images/") and path.endswith("/json"):
            reference = path[len("/images/"):-len("/json")]
            image = self.images.get(reference)
            if image is None and "@" in reference:
                tagged, digest = reference.rsplit("@", 1)
                name = tagged.rsplit(":", 1)[0] if ":" in tagged.rsplit("/", 1)[-1] else tagged
                image = self.images.get(f"{name}@{digest}")
            return response(200, image) if image else response(404, {"message": "No such image"})
        if path in ("/images/json", "/images"):
            return response(200, list(self.images.values()))
        if path == "/containers/json":
            return response(200, [{"Id": v["Id"], "Names": [name], "Labels": v["Config"]["Labels"],
                                   "State": v["State"]["Status"]} for name, v in self.containers.items()])
        if path == "/containers/create" and method == "POST":
            name = "/" + get("name")
            identifier = sha256(name.encode()).hexdigest()
            self.containers[name] = {
                "Id": identifier, "Name": name, "Config": body, "HostConfig": body.get("HostConfig", {}),
                "State": {"Running": False, "Status": "created", "StartedAt": "0001-01-01T00:00:00Z"},
                "NetworkSettings": {"Networks": body.get("NetworkingConfig", {}).get("EndpointsConfig", {}),
                                    "Ports": body.get("HostConfig", {}).get("PortBindings", {})},
                "Mounts": [],
            }
            return response(201, {"Id": identifier})
        if path.startswith("/containers/"):
            name, _, action = path[len("/containers/"):].partition("/")
            row = self.containers.get("/" + name) or next(
                (v for v in self.containers.values() if v["Id"] == name), None,
            )
            if row is None:
                return response(404, {"message": "No such container"})
            if action == "json":
                return response(200, row)
            if action == "archive" and method == "PUT":
                return response(200)
            if action in ("start", "stop") and method == "POST":
                service = row["Config"]["Labels"].get("dev.lando.service")
                running = action == "start" and service not in self.completion_services
                row["State"] = {"Running": running, "Status": "running" if running else "exited",
                                "StartedAt": "2026-01-01T00:00:00Z", "ExitCode": 0,
                                "Health": {"Status": "healthy"}}
                return response(204)
            if action == "wait" and method == "POST" and row["State"]["Status"] == "exited":
                code = row["State"]["ExitCode"]
                return response(200, code if libpod else {"StatusCode": code})
            if method == "DELETE":
                del self.containers[row["Name"]]
                return response(204)
            if action == "exec":
                identifier = sha256(raw).hexdigest()
                self.execs.add(identifier)
                return response(201, {"Id": identifier})
        if path.startswith("/exec/"):
            identifier, _, action = path[len("/exec/"):].partition("/")
            if identifier in self.execs:
                if action == "start":
                    return response(200)
                if action == "json":
                    return response(200, {"Running": False, "ExitCode": 0})
        return None
