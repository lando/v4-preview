"""Structural wire comparison, with a separate identity namespace per run."""

from base64 import b64decode
from collections import Counter
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass
from hashlib import sha256
from io import BytesIO
import json
import re
from tarfile import TarError, open as open_tar
from typing import Final, NotRequired, TypeAlias, TypedDict
from urllib.parse import parse_qs, unquote


Json: TypeAlias = (
    str | int | float | bool | None | list["Json"] | dict[str, "Json"]
)
READ_JSON: Final[Callable[[bytes], Json]] = json.loads


class Request(TypedDict):
    method: str
    path: str
    query: str
    bodyBase64: str
    session: NotRequired[str]
    serviceNs: NotRequired[int]


WRITE_METHODS: Final = frozenset(("POST", "PUT", "DELETE"))
READ_METHODS: Final = frozenset(("GET", "HEAD"))


VOLUME_INSTANCE: Final = "dev.lando.volume-instance"
UUID: Final = re.compile(
    r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}",
    re.IGNORECASE,
)
ENGINE_ID: Final = re.compile(r"[0-9a-f]{64}")
DynamicBindings: TypeAlias = Mapping[str, frozenset[str]]


def container_id(name: str, generation: int) -> str:
    """The recorder's ID of the nth container created under a name: a recreated container is a new one."""
    return sha256(f"/{name}#{generation}".encode()).hexdigest()


class Symbols:
    """Assign symbols in encounter order and keep repeated references linked."""

    def __init__(self) -> None:
        self.tables: dict[str, dict[str, str]] = {}
        self.generations: Counter[str] = Counter()

    def replace(self, family: str, value: str) -> str:
        table = self.tables.setdefault(family, {})
        return table.setdefault(value, f"<{family}-{len(table) + 1}>")

    def network_created(self, name: str) -> None:
        """This recorder derives resource IDs from create names, so the name identifies one in any order."""
        self.tables.setdefault("networks", {})[sha256(name.encode()).hexdigest()] = f"<networks:{name}>"

    def container_created(self, name: str) -> None:
        self.generations[name] += 1
        generation = self.generations[name]
        self.tables.setdefault("containers", {})[container_id(name, generation)] = f"<containers:{name}#{generation}>"


@dataclass(frozen=True, slots=True)
class Trace:
    lines: tuple[str, ...]
    invalid: tuple[str, ...]


def archive(raw: bytes, aliases: Mapping[str, str]) -> Json:
    """Compare archive entries and their bytes, not tar format or header mtime."""
    try:
        with open_tar(fileobj=BytesIO(raw), mode="r:*") as tar:
            entries: list[Json] = []
            for member in tar:
                content = tar.extractfile(member) if member.isfile() else None
                data = content.read() if content else None
                if data is not None and member.name == "Dockerfile" and aliases:
                    encoded = {old.encode(): new.encode() for old, new in aliases.items()}
                    data = re.sub(
                        rb"(?im)^([ \t]*FROM[ \t]+(?:--platform=[^ \t\r\n]+[ \t]+)?)([^ \t\r\n]+)",
                        lambda match: match[1] + encoded.get(match[2], match[2]),
                        data,
                    )
                entries.append({
                    "name": member.name, "type": member.type.hex(), "mode": member.mode,
                    "uid": member.uid, "gid": member.gid, "user": member.uname,
                    "group": member.gname, "link": member.linkname, "size": member.size if data is None else len(data),
                    "sha256": sha256(data).hexdigest() if data is not None else None,
                    "headers": {k: v for k, v in member.pax_headers.items() if k != "mtime"},
                })
            return entries
    except (TarError, EOFError, OSError):
        return {"sha256": sha256(raw).hexdigest(), "bytes": len(raw)}


def decoded_body(request: Request, aliases: Mapping[str, str]) -> Json:
    raw = b64decode(request["bodyBase64"])
    if not raw:
        return None
    if request["path"].endswith(("/archive", "/build")):
        return archive(raw, aliases if request["path"].endswith("/build") else {})
    try:
        value = READ_JSON(raw)
    except (UnicodeDecodeError, json.JSONDecodeError):
        return {"sha256": sha256(raw).hexdigest(), "bytes": len(raw)}
    return value


def route(path: str) -> list[str]:
    return [unquote(part) for part in path.split("/")]


def normalize(requests: Iterable[Request], dynamic: DynamicBindings, symbols: Symbols | None = None) -> Trace:
    """Keep wire order, occurrence identity, and fields outside known ID slots."""
    symbols = Symbols() if symbols is None else symbols
    invalid: list[str] = []
    lines: list[str] = []
    for request in requests:
        path = route(request["path"])
        marker = path[2] if len(path) > 2 else ""
        offset = 3 if marker == "libpod" else 2
        resource = path[offset:]
        query = parse_qs(request["query"], keep_blank_values=True)
        body = decoded_body(request, symbols.tables.get("build-base", {}))
        session = request.get("session")
        if session is not None:
            if UUID.fullmatch(session):
                session = symbols.replace("session", session.lower())
            else:
                invalid.append(f"{request['path']}: invalid build session UUID")
        if len(resource) >= 2 and resource[0] in ("containers", "networks", "exec"):
            family, target = resource[:2]
            if ENGINE_ID.fullmatch(target):
                path[offset + 1] = symbols.replace(family, target)
        if resource == ["networks", "create"] and isinstance(body, dict):
            name = body.get("Name", body.get("name"))
            if isinstance(name, str):
                symbols.network_created(name)
        if resource == ["containers", "create"] and (names := query.get("name")):
            symbols.container_created(names[0])
        if resource == ["volumes", "create"]:
            if isinstance(body, dict):
                labels = body.get("Labels", body.get("labels"))
                if isinstance(labels, dict) and VOLUME_INSTANCE in labels:
                    value = labels[VOLUME_INSTANCE]
                    if isinstance(value, str) and UUID.fullmatch(value):
                        labels[VOLUME_INSTANCE] = symbols.replace("vol", value.lower())
                    else:
                        invalid.append(f"{request['path']}: invalid volume UUID")
        if len(resource) == 3 and resource[0] == "networks" and resource[2] in ("connect", "disconnect"):
            if isinstance(body, dict):
                target = body.get("Container")
                if isinstance(target, str) and ENGINE_ID.fullmatch(target):
                    body["Container"] = symbols.replace("containers", target)
        if resource == ["containers", "json"] and "filters" in query:
            for index, raw_filters in enumerate(query["filters"]):
                try:
                    filters = READ_JSON(raw_filters.encode())
                except json.JSONDecodeError:
                    continue
                if isinstance(filters, dict):
                    for key, family in (("network", "networks"), ("id", "containers")):
                        values = filters.get(key)
                        if isinstance(values, list):
                            filters[key] = [
                                symbols.replace(family, value)
                                if isinstance(value, str) and ENGINE_ID.fullmatch(value) else value
                                for value in values
                            ]
                    query["filters"][index] = json.dumps(filters, sort_keys=True)
        if resource == ["containers", "create"] and isinstance(body, dict):
            host = body.get("HostConfig")
            if isinstance(host, dict):
                bindings = host.get("PortBindings")
                if isinstance(bindings, dict):
                    authored_dynamic = dynamic.get(query.get("name", [""])[0], frozenset())
                    for endpoint in sorted(authored_dynamic & bindings.keys()):
                        entries = bindings[endpoint]
                        if isinstance(entries, list):
                            for entry in entries:
                                if isinstance(entry, dict):
                                    port = entry.get("HostPort")
                                    if isinstance(port, str) and port.isascii() and port.isdigit() and 0 < int(port) < 65536:
                                        entry["HostPort"] = symbols.replace("port", port)
                                    elif port not in ("", None):
                                        invalid.append(f"{request['path']}: invalid dynamic port")
        if len(resource) == 3 and resource[0] == "containers" and resource[2] == "exec" and isinstance(body, dict):
            command = body.get("Cmd")
            if isinstance(command, list) and command[1:3] == ["exec-run", "--nonce"] and len(command) > 3:
                nonce = command[3]
                if isinstance(nonce, str) and re.fullmatch("[0-9a-f]{32}", nonce):
                    command[3] = symbols.replace("nonce", nonce)
                else:
                    invalid.append(f"{request['path']}: invalid supervisor nonce")
        if resource == ["build"] and "session" in query:
            for index, value in enumerate(query["session"]):
                if UUID.fullmatch(value):
                    query["session"][index] = symbols.replace("session", value.lower())
                else:
                    invalid.append(f"{request['path']}: invalid build session ID")
        if len(resource) == 3 and resource[0] == "images" and resource[2] == "tag":
            tags = query.get("tag", [])
            repos = query.get("repo", [])
            if len(tags) == len(repos) == 1 and repos[0].startswith("lando-build-") and tags[0].startswith("base-"):
                token = tags[0].removeprefix("base-")
                if UUID.fullmatch(token):
                    tags[0] = symbols.replace("build-base", f"{repos[0]}:{tags[0]}")
                else:
                    invalid.append(f"{request['path']}: invalid temporary build tag UUID")
        if len(resource) >= 2 and resource[0] == "images":
            path[offset + 1] = symbols.tables.get("build-base", {}).get(resource[1], resource[1])
        lines.append(json.dumps({
            "method": request["method"], "path": path, "query": query, "body": body, "session": session,
        }, sort_keys=True) + "\n")
    return Trace(tuple(lines), tuple(invalid))
