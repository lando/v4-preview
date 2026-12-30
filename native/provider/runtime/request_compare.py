"""Compare saved fixture phases without changing their raw exchanges."""

from collections.abc import Sequence
from difflib import unified_diff
import json
from pathlib import Path

from request_capture import Capture
from request_trace import Symbols, normalize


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


def compare_phases(workspace: Path, dialect: str, phases: Sequence[str]) -> dict[str, str]:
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
    for phase in phases:
        suffix = "" if phase == "apply" else f"-{phase}"
        normalized = []
        statuses = []
        for side, scope in zip(("reference", "native"), symbols, strict=True):
            path = workspace / f"{dialect}-{side}{suffix}.json"
            if not path.exists():
                continue
            raw: Capture = json.loads(path.read_text())
            statuses.append(status(raw))
            normalized.append(normalize(raw["requests"], dynamic, scope))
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
        if phase not in ("resume", "recreate"):
            outcomes[f"{dialect}{suffix}"] = outcome
    return outcomes
