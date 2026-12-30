"""Attribute accepted wire differences without changing exact parity."""

from base64 import b64encode
from collections import Counter
from collections.abc import Iterable
from difflib import SequenceMatcher
from hashlib import sha256
import json
from pathlib import Path
import sys
from typing import NamedTuple
from urllib.parse import parse_qs

from request_trace import (
    ENGINE_ID, UUID, VOLUME_INSTANCE, WRITE_METHODS, Json, Request, Symbols, container_id, decoded_body, normalize, route,
)


class Attribution(NamedTuple):
    addressed_by_id: int
    volume_checks: int
    remaining_reference: int
    remaining_native: int
    remaining_routes: dict[str, int]
    order_only: bool = False


def resource(request: Request) -> list[str]:
    parts = route(request["path"])[2:]
    return parts[1:] if parts[:1] == ["libpod"] else parts


def volume_create(request: Request) -> tuple[str, dict[str, Json]] | None:
    if request["method"] != "POST" or resource(request) != ["volumes", "create"]:
        return None
    body = decoded_body(request, {})
    if not isinstance(body, dict) or set(body) != {"Name", "Labels"}:
        return None
    name, labels = body["Name"], body["Labels"]
    if not isinstance(name, str) or not isinstance(labels, dict):
        return None
    instance = labels.get(VOLUME_INSTANCE)
    if not isinstance(instance, str) or not UUID.fullmatch(instance):
        return None
    return name, {key: value for key, value in labels.items() if key != VOLUME_INSTANCE}


class PhaseAttribution:
    """The recorder computes IDs from names; only observed creates establish that relation."""

    def __init__(self) -> None:
        self._names: dict[str, str] = {}
        self._generations = (Counter[str](), Counter[str]())
        self._networks: dict[str, str] = {}
        self._created = (set[str](), set[str]())
        self._volumes: tuple[dict[str, dict[str, Json]], dict[str, dict[str, Json]]] = ({}, {})
        self._addressed = (Symbols(), Symbols())

    def _canonical_address(self, request: Request, known: set[str]) -> Request:
        parts = route(request["path"])
        area = resource(request)
        if (len(area) == 3 and area[0] == "containers" and area[2] in ("start", "exec")
                and request["method"] == "POST" and area[1] in known):
            # Only the target segment changes, so any query or body difference stays visible.
            raw = request["path"].rsplit("/", 2)
            return {**request, "path": "/".join((raw[0], self._names[area[1]], parts[-1]))}
        if (len(area) == 3 and area[0] == "networks" and area[2] == "connect"
                and request["method"] == "POST"):
            body = decoded_body(request, {})
            if isinstance(body, dict) and isinstance(target := body.get("Container"), str):
                if target in known:
                    body["Container"] = self._names[target]
                network = self._networks.get(area[1])
                path = request["path"] if network is None else "/".join((
                    request["path"].rsplit("/", 2)[0], network, "connect",
                ))
                return {**request, "bodyBase64": b64encode(json.dumps(body).encode()).decode(), "path": path}
        return request

    def _address_delta(self, left: Request, right: Request) -> tuple[bool, bool]:
        before, after = resource(left), resource(right)
        if before[:1] == ["containers"] and len(before) == len(after) == 3:
            return before[1] != after[1] and self._names.get(before[1]) == after[1], False
        if before[:1] == ["networks"] and before[2:] == ["connect"]:
            a, b = decoded_body(left, {}), decoded_body(right, {})
            if isinstance(a, dict) and isinstance(b, dict) and isinstance(name := a.get("Container"), str):
                return name != b.get("Container") and self._names.get(name) == b.get("Container"), before[1] != after[1]
        return False, False

    def compare(
        self, reference: Iterable[Request], native: Iterable[Request], dynamic: dict[str, frozenset[str]],
    ) -> Attribution:
        left, right = list(reference), list(native)
        prior = self._volumes[0].keys() & self._volumes[1].keys()
        native_checks: Counter[str] = Counter()
        removed_volumes: set[str] = set()
        for request in right:
            path = resource(request)
            if len(path) == 2 and path[0] == "volumes":
                if request["method"] == "DELETE":
                    removed_volumes.add(path[1])
                elif request["method"] == "GET" and path[1] not in removed_volumes:
                    native_checks[path[1]] += 1
        native_creates = {
            body["Name"] for request in right
            if request["method"] == "POST" and resource(request) == ["volumes", "create"]
            and isinstance(body := decoded_body(request, {}), dict) and isinstance(body.get("Name"), str)
        }
        kept: list[list[Request]] = [[], []]
        removed = 0
        for side, stream in enumerate((left, right)):
            volumes = self._volumes[side]
            for request in stream:
                method, path = request["method"], resource(request)
                if method == "POST" and path == ["containers", "create"]:
                    names = parse_qs(request["query"]).get("name", [])
                    if len(names) == 1 and names[0] and not ENGINE_ID.fullmatch(names[0]):
                        self._created[side].add(names[0])
                        self._generations[side][names[0]] += 1
                        self._names[names[0]] = container_id(names[0], self._generations[side][names[0]])
                if method == "POST" and path == ["networks", "create"]:
                    body = decoded_body(request, {})
                    if isinstance(body, dict) and isinstance(name := body.get("Name", body.get("name")), str):
                        self._networks[name] = sha256(name.encode()).hexdigest()
                volume = volume_create(request)
                if volume is not None:
                    name, labels = volume
                    if (side == 0 and name in prior and name not in native_creates and native_checks[name] > 0
                            and volumes.get(name) == labels == self._volumes[1].get(name)):
                        native_checks[name] -= 1
                        removed += 1
                        continue
                    volumes.setdefault(name, labels)
                elif method == "DELETE" and len(path) == 2 and path[0] == "volumes":
                    volumes.pop(path[1], None)
                if method in WRITE_METHODS:
                    kept[side].append(request)
        def unordered(row: Request) -> tuple[str, Json, tuple[str, ...]]:
            # Symbols restart per request, so the raw path and container keep which resource it names.
            body = decoded_body(row, {})
            return row["path"], body.get("Container") if isinstance(body, dict) else None, normalize([row], dynamic, Symbols()).lines

        addressed: list[tuple[str, ...]] = []
        known = self._created[0] & self._created[1]
        for side, rows in enumerate(kept):
            addressed.append(normalize(
                (self._canonical_address(row, known) for row in rows), dynamic, self._addressed[side],
            ).lines)
        same_by_id = 0
        ref_remaining = native_remaining = 0
        routes: Counter[str] = Counter()
        for tag, start_left, end_left, start_right, end_right in SequenceMatcher(
            None, *addressed, autojunk=False,
        ).get_opcodes():
            if tag == "equal":
                for i, j in zip(range(start_left, end_left), range(start_right, end_right), strict=True):
                    same, residual = self._address_delta(kept[0][i], kept[1][j])
                    same_by_id += same
                    ref_remaining += residual
                    native_remaining += residual
                    if residual:
                        routes["network address differs"] += 1
            else:
                ref_remaining += end_left - start_left
                native_remaining += end_right - start_right
                for side, rows in (
                    ("reference", kept[0][start_left:end_left]), ("native", kept[1][start_right:end_right]),
                ):
                    for request in rows:
                        path = resource(request)
                        if len(path) > 1 and path[0] in ("containers", "networks", "images", "volumes", "exec"):
                            if path[1] not in ("create", "pull", "prune"):
                                path[1] = "{target}"
                        routes[f"{side}: {request['method']} /{'/'.join(path)}"] += 1
        order_only = bool(ref_remaining or native_remaining) and not routes["network address differs"] and (
            Counter(unordered(self._canonical_address(row, known)) for row in kept[0])
            == Counter(unordered(self._canonical_address(row, known)) for row in kept[1])
        )
        return Attribution(same_by_id, removed, ref_remaining, native_remaining, dict(+routes), order_only)


def report(run: Path) -> None:
    for receipt in sorted(run.glob("*/result.json")):
        result = json.loads(receipt.read_text())
        for dialect in ("docker", "podman"):
            plan_path = receipt.parent / f"{dialect}.json"
            if not plan_path.exists():
                continue
            plan = json.loads(plan_path.read_text())
            dynamic = {
                f"lando-{plan['id']}--{name}": frozenset(
                    f"{endpoint['port']}/{endpoint['protocol']}"
                    for endpoint in service.get("endpoints", [])
                    if endpoint["kind"] == "published" and "hostPort" not in endpoint["publication"]
                )
                for name, service in plan["services"].items()
            }
            attribution = PhaseAttribution()
            strict_symbols = (Symbols(), Symbols())
            for phase in ("apply", "warm-start", "restart", "stop", "resume", "keep-data", "recreate", "destroy"):
                key = dialect if phase == "apply" else f"{dialect}-{phase}"
                if result.get(key) not in ("identical", "different"):
                    continue
                suffix = "" if phase == "apply" else f"-{phase}"
                left, right = (
                    json.loads((receipt.parent / f"{dialect}-{side}{suffix}.json").read_text())["requests"]
                    for side in ("reference", "native")
                )
                strict_left, strict_right = (
                    normalize((request for request in stream if request["method"] in WRITE_METHODS), dynamic, symbols)
                    for stream, symbols in zip((left, right), strict_symbols, strict=True)
                )
                print(json.dumps({
                    "phase": key, "fixture": result["fixture"],
                    "exact": strict_left == strict_right and not strict_left.invalid,
                    **attribution.compare(left, right, dynamic)._asdict(),
                }))


if __name__ == "__main__":
    report(Path(sys.argv[1]))
