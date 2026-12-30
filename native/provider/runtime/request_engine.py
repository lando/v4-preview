# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
# No container engine or outbound client is used.
"""A recording Unix HTTP socket with isolated resource state."""

from base64 import b64encode
from collections import Counter
from hashlib import sha256
from http.server import BaseHTTPRequestHandler
from socketserver import ThreadingMixIn, UnixStreamServer
from threading import Condition
from time import perf_counter_ns
from typing import NamedTuple, TypedDict
from urllib.parse import parse_qs, unquote, urlsplit
import json
import re
from request_trace import Json, READ_METHODS, Request


class Reply(NamedTuple):
    status: int
    body: bytes


class ImageRecord(TypedDict):
    Id: str
    Config: dict[str, Json]
    RepoTags: list[str]
    RepoDigests: list[str]


def response(status: int, value: object = None) -> Reply:
    return Reply(status, b"" if value is None else json.dumps(value).encode())


def inspected_mounts(host: dict) -> list[dict[str, Json]]:
    """The mounts a daemon reports for a create request's binds and mounts."""
    requested = [
        ("bind" if source.startswith("/") else "volume", source, target, "ro" not in options.split(","))
        for source, target, options in ((*bind.split(":", 2), "")[:3] for bind in host.get("Binds") or [])
    ]
    requested += [
        (mount["Type"], mount.get("Source", ""), mount["Target"], not mount.get("ReadOnly", False))
        for mount in host.get("Mounts") or []
    ]
    return [
        {"Type": kind, **({"Name": source, "Source": f"/engine/volumes/{source}/_data"} if kind == "volume"
                          else {"Source": source}), "Destination": target, "RW": writable}
        for kind, source, target, writable in requested
    ]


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
        session = self.headers.get("X-Docker-Expose-Session-Uuid")
        reply = self.server.request(self.command, self.path, body, session)
        if reply.status == 101:
            self.close_connection = True
            self.send_response(101)
            self.send_header("Connection", "Upgrade")
            self.send_header("Upgrade", "h2c")
            self.end_headers()
            # No gRPC build inputs are requested by this fake. Keep the upgraded
            # client session alive while the independent HTTP build request runs.
            self.wfile.write(b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n\x00\x00\x00\x04\x00\x00\x00\x00\x00")
            while self.rfile.read(1):
                pass
            return
        self.send_response(reply.status)
        if self.server.docker_api is not None:
            self.send_header("API-Version", self.server.docker_api)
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

    def __init__(self, socket_path: str, completion_services: frozenset[str] = frozenset(),
                 *, docker_api: str | None = None) -> None:
        super().__init__(socket_path, Handler)
        self.lock = Condition()
        self.closing = False
        self.docker_api = docker_api
        self.requests: list[Request] = []
        self.unhandled: list[str] = []
        self.networks: dict = {}
        self.volumes: dict = {}
        self.images: dict[str, ImageRecord] = {}
        self.containers: dict = {}
        self.creations: Counter[str] = Counter()
        self.execs: set[str] = set()
        self.completion_services = completion_services

    def shutdown(self) -> None:
        with self.lock:
            self.closing = True
            self.lock.notify_all()
        super().shutdown()

    def image(self, reference: str) -> ImageRecord | None:
        identifier = f"sha256:{reference.removeprefix('sha256:')}"
        return self.images.get(reference) or next((row for row in self.images.values() if row["Id"] == identifier), None)

    def container(self, reference: str):
        return self.containers.get("/" + reference) or next(
            (row for row in self.containers.values() if row["Id"] == reference), None,
        )

    def request(self, method: str, target: str, raw: bytes, session: str | None = None) -> Reply:
        start = perf_counter_ns()
        url = urlsplit(target)
        with self.lock:
            recorded: Request = {"method": method, "path": url.path, "query": url.query,
                                 "bodyBase64": b64encode(raw).decode()}
            if session is not None:
                recorded["session"] = session
            self.requests.append(recorded)
            path = unquote(re.sub(r"^/v\d+(?:\.\d+)+", "", url.path))
            query = parse_qs(url.query, keep_blank_values=True)
            reply = Reply(101, b"") if path == "/session" and method == "POST" and session else (
                self.dispatch(method, path, query, raw)
            )
            if method in READ_METHODS:
                recorded["serviceNs"] = perf_counter_ns() - start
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
            return response(200, {"Version": "27.5.1", "ApiVersion": self.docker_api or "1.44", "MinAPIVersion": "1.24"})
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
            if name in inventory:
                return response(409 if path.startswith("/networks") else 200, inventory[name])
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
            if kind == "networks" and method == "POST" and action in ("connect", "disconnect"):
                container = self.container(body["Container"])
                if container is None:
                    return response(404, {"message": "No such container"})
                networks = container["NetworkSettings"]["Networks"]
                if action == "connect":
                    networks[row["Name"]] = {**body.get("EndpointConfig", {}), "NetworkID": row["Id"]}
                else:
                    networks.pop(row["Name"], None)
                return response(200)
            return response(200, row)
        if path in ("/images/pull", "/images/create", "/build") and method == "POST":
            reference = get("reference") or get("t") or get("fromImage")
            if get("tag"):
                reference += ("@" if get("tag").startswith("sha256:") else ":") + get("tag")
            label = json.loads(get("labels", "{}"))
            identifier = "sha256:" + sha256(raw if path == "/build" else reference.encode()).hexdigest()
            image = ImageRecord(Id=identifier, Config={"Labels": label, "User": "", "Entrypoint": None},
                                RepoTags=[reference] if reference else [], RepoDigests=[])
            self.images[reference or identifier] = image
            if path == "/build":
                return Reply(200, json.dumps({"aux": {"ID": identifier}}).encode() + b"\n")
            return Reply(200, b'{"status":"Complete"}\n')
        if path.startswith("/images/") and path.endswith("/json"):
            reference = path[len("/images/"):-len("/json")]
            image = self.image(reference)
            if image is None and "@" in reference:
                tagged, digest = reference.rsplit("@", 1)
                name = tagged.rsplit(":", 1)[0] if ":" in tagged.rsplit("/", 1)[-1] else tagged
                image = self.images.get(f"{name}@{digest}")
            return response(200, image) if image else response(404, {"message": "No such image"})
        if path.startswith("/images/") and path.endswith("/tag") and method == "POST":
            source = path.removeprefix("/images/").removesuffix("/tag")
            image = self.image(source)
            if image is None:
                return response(404, {"message": "No such image"})
            alias = f"{get('repo')}:{get('tag', 'latest')}"
            self.images[alias] = {**image, "RepoTags": [alias]}
            return response(201)
        if path.startswith("/images/") and method == "DELETE":
            if self.images.pop(path.removeprefix("/images/"), None) is None:
                return response(404, {"message": "No such image"})
            return response(200, [])
        if path in ("/images/json", "/images"):
            return response(200, list(self.images.values()))
        if path == "/containers/json":
            return response(200, [{"Id": v["Id"], "Names": [name], "Labels": v["Config"]["Labels"],
                                   "State": v["State"]["Status"]} for name, v in self.containers.items()])
        if path == "/containers/create" and method == "POST":
            name = "/" + get("name")
            if name in self.containers:
                return response(409, {"message": "Container name is already in use"})
            # A recreated container is a new container.
            self.creations[name] += 1
            identifier = sha256(f"{name}#{self.creations[name]}".encode()).hexdigest()
            self.containers[name] = {
                "Id": identifier, "Name": name, "Config": body, "HostConfig": body.get("HostConfig", {}),
                "State": {"Running": False, "Status": "created", "StartedAt": "0001-01-01T00:00:00Z"},
                "NetworkSettings": {"Networks": body.get("NetworkingConfig", {}).get("EndpointsConfig", {}),
                                    "Ports": body.get("HostConfig", {}).get("PortBindings", {})},
                "Mounts": inspected_mounts(body.get("HostConfig", {})),
            }
            return response(201, {"Id": identifier})
        if path.startswith("/containers/"):
            name, _, action = path[len("/containers/"):].partition("/")
            row = self.container(name)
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
                self.lock.notify_all()
                return response(204)
            if action == "wait" and method == "POST":
                settled = self.lock.wait_for(lambda: self.closing or row["Name"] not in self.containers
                                             or row["State"]["Status"] == "exited", timeout=30)
                if not settled:
                    self.unhandled.append(f"POST {path} (wait did not settle)")
                if row["State"]["Status"] != "exited":
                    return response(404 if row["Name"] not in self.containers else 503)
                code = row["State"]["ExitCode"]
                return response(200, code if libpod else {"StatusCode": code})
            if method == "DELETE":
                del self.containers[row["Name"]]
                self.lock.notify_all()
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
