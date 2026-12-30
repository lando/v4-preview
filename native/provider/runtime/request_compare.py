"""Compare saved fixture phases without changing their raw exchanges."""

from collections import Counter
from collections.abc import Iterable, Sequence
from difflib import unified_diff
import json
from pathlib import Path
import re
from typing import TypedDict

from request_capture import Capture
from request_trace import READ_METHODS, WRITE_METHODS, Request, Symbols, normalize


class ReadCounts(TypedDict):
    counts: dict[str, int]
    serviceNs: dict[str, int]


def reads(requests: Iterable[Request]) -> ReadCounts:
    counts: Counter[str] = Counter()
    service_ns: Counter[str] = Counter()
    for request in requests:
        method = request["method"]
        if method not in READ_METHODS:
            continue
        path = re.sub(r"^/v\d+(?:\.\d+)+", "", request["path"])
        path = re.sub(
            r"^(/(?:libpod/)?(?:containers|networks|images|volumes|exec)/)(?!json$|prune$)[^/]+",
            r"\1{id}",
            path,
        )
        endpoint = f"{method} {path}"
        counts[endpoint] += 1
        service_ns[endpoint] += request.get("serviceNs", 0)
    return {"counts": dict(counts), "serviceNs": dict(service_ns)}


def status(result: Capture) -> str:
    if result["unhandled"]:
        return "unhandled"
    if result["exit"] is None:
        return "timeout"
    if result["exit"] != 0:
        if "bwrap:" in result["stderr"] or result["stderr"].startswith("error: Cannot find"):
            return "harness-error"
        if "plan admission failed" in result["stderr"] or "plan decode failed" in result["stderr"]:
            return "plan-refusal"
        return "refusal"
    return "applied" if result["requests"] else "empty"


def compare_phases(
    workspace: Path, dialect: str, phases: Sequence[str],
) -> tuple[dict[str, str], dict[str, dict[str, ReadCounts]]]:
    plan = json.loads((workspace / f"{dialect}.json").read_text())
    dynamic = {
        f"lando-{plan['id']}--{name}": frozenset(
            f"{endpoint['port']}/{endpoint['protocol']}"
            for endpoint in service.get("endpoints", [])
            if endpoint["kind"] == "published" and "hostPort" not in endpoint["publication"]
        )
        for name, service in plan["services"].items()
    }
    symbols = (Symbols(), Symbols())
    outcomes: dict[str, str] = {}
    read_counts: dict[str, dict[str, ReadCounts]] = {}
    for phase in phases:
        suffix = "" if phase == "apply" else f"-{phase}"
        normalized = []
        statuses = []
        phase_counts: dict[str, ReadCounts] = {}
        for side, scope in zip(("reference", "native"), symbols, strict=True):
            path = workspace / f"{dialect}-{side}{suffix}.json"
            if not path.exists():
                continue
            raw: Capture = json.loads(path.read_text())
            statuses.append(status(raw))
            normalized.append(normalize((r for r in raw["requests"] if r["method"] in WRITE_METHODS), dynamic, scope))
            phase_counts[side] = reads(raw["requests"])
        outcome = "not-recordable"
        if len(normalized) == 2:
            left, right = normalized
            delta = unified_diff(left.lines, right.lines, fromfile="reference", tofile="native")
            (workspace / f"{dialect}{suffix}.diff").write_text("".join(delta))
            if left.invalid or right.invalid:
                (workspace / f"{dialect}{suffix}-invalid.json").write_text(json.dumps({
                    "reference": left.invalid, "native": right.invalid,
                }))
            if statuses == ["applied", "applied"]:
                outcome = "identical" if left == right and not left.invalid else "different"
            else:
                outcome = "/".join(statuses)
        key = f"{dialect}{suffix}"
        outcomes[key] = outcome
        read_counts[key] = phase_counts
    return outcomes, read_counts
