# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
# python3 -B trust/test-inventory.py CORPUS REFERENCE NATIVE_CALLER
"""Compare the real reference CLI's approval inventory against native discovery."""

import json
import subprocess
import sys
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from functools import partial
from pathlib import Path
from tempfile import TemporaryDirectory


@dataclass(frozen=True, slots=True)
class Case:
    oracle: Path
    app: Path
    home: Path


@dataclass(frozen=True, slots=True)
class Comparison:
    case: str
    missing: tuple[str, ...] = ()
    extra: tuple[str, ...] = ()
    missing_grants: tuple[str, ...] = ()
    extra_grants: tuple[str, ...] = ()
    unreviewable: tuple[str, ...] = ()
    blocked: str = ""


def compare(reference: Path, native: Path, case: Case) -> Comparison:
    case.home.mkdir()
    env = {
        "HOME": str(case.home),
        "XDG_CONFIG_HOME": str(case.home / ".config"),
        "XDG_CACHE_HOME": str(case.home / ".cache"),
        "XDG_DATA_HOME": str(case.home / ".local" / "share"),
        "PATH": "/usr/bin:/bin",
        "LANDO_TELEMETRY": "0",
    }
    ref = subprocess.run(
        [reference, "app:trust", "--format=json"], cwd=case.app, env=env,
        stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=45, check=False,
    )
    body = json.loads(ref.stdout)
    act = body["result"] if body["ok"] else body["error"]
    expected = Counter(
        f'{item["kind"]}:{json.dumps(item["path"], ensure_ascii=False, separators=(",", ":"))}'
        for item in act.get("items", [])
    )
    expected_records = Counter[str]()
    records = case.home / ".config" / "lando" / "host-approvals.json"
    if records.exists():
        expected_records.update(f'{row["scope"]} {row["digest"]}'
                                for row in json.loads(records.read_text())["data"])
    local = subprocess.run(
        [native, "inventory", case.app, case.oracle], cwd=case.app, env=env,
        stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=45, check=False,
    )
    blocked = "" if body["ok"] else f'reference:{act["_tag"]}'
    if local.returncode != 0:
        return Comparison(case.oracle.stem, tuple(expected.elements()), missing_grants=tuple(expected_records.elements()),
                          blocked=f"native:exit-{local.returncode} {local.stderr.strip()[:220]}")
    given = json.loads(local.stdout)
    if isinstance(given, dict):
        return Comparison(case.oracle.stem, tuple(expected.elements()), missing_grants=tuple(expected_records.elements()),
                          blocked=f'native:{given["blocked"]}')
    observed = Counter(
        f'{item["kind"]}:{json.dumps(item["path"], ensure_ascii=False, separators=(",", ":"))}'
        for item in given
    )
    # One auth grant can have several display items, for example a task's
    # host variable and its host command.
    actual_records = Counter(set(f'{item["scope"]} {digest}' for item in given for digest in item["digests"]))
    unknown = tuple(f'{item["kind"]}:{item["path"]} ({item["unreviewable"]})'
                    for item in given if item["unreviewable"])
    return Comparison(case.oracle.stem, tuple((expected - observed).elements()),
                      tuple((observed - expected).elements()), tuple((expected_records - actual_records).elements()),
                      tuple((actual_records - expected_records).elements()), unknown, blocked)


def main(corpus: Path, reference: Path, native: Path) -> int:
    counts = Counter[str]()
    with TemporaryDirectory(prefix="trust-docs-", dir="/tmp/opencode") as temp:
        cases = [
            Case(file, corpus / "apps" / file.stem, Path(temp) / file.stem)
            for file in sorted((corpus / "o").glob("*.json"))
            if json.loads(file.read_text()).get("ok")
        ]
        assert len(cases) == 321, len(cases)
        work = partial(compare, reference, native)
        with ThreadPoolExecutor(max_workers=4) as pool:
            for result in pool.map(work, cases):
                differences = False
                for name, entries in (
                    ("missing", result.missing), ("extra", result.extra),
                    ("missing_grants", result.missing_grants), ("extra_grants", result.extra_grants),
                    ("unreviewable", result.unreviewable), ("blocked", (result.blocked,) if result.blocked else ()),
                ):
                    if entries:
                        differences = True
                        counts[name] += len(entries)
                        print(f"{result.case} {name}: {', '.join(entries)}")
                if not differences:
                    counts["equal"] += 1
    print(f"{len(cases)} accepted corpus cases: {dict(counts)}")
    return 0 if counts["equal"] == len(cases) else 1


if __name__ == "__main__":
    raise SystemExit(main(*(Path(arg).resolve(strict=True) for arg in sys.argv[1:])))
