#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""Compare conversion (not detection) against a compiled TypeScript CLI."""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Final

from .init import snapshot
from .translate_detect import COMMAND, FIXTURES, generated_landofiles

FORMATS: Final = ("json", "text")


@dataclass(frozen=True, slots=True)
class Scenario:
    name: str
    project: Path
    source: Path | None


def scenarios(work: Path) -> tuple[Scenario, ...]:
    dirs = sorted({file.parent for file in FIXTURES.rglob(".lando.yml")})
    cases = [
        Scenario(f"fixture/{source.relative_to(FIXTURES)}", work / "fixtures" / str(index), source)
        for index, source in enumerate(dirs)
    ]
    for fixture in generated_landofiles():
        project = work / "generated" / fixture.name
        project.mkdir(parents=True, exist_ok=True)
        _ = (project / "compose.yaml").write_text("services:\n  appserver:\n    image: nginx\n")
        _ = (project / ".lando.yml").write_text(fixture.body)
        for name, text in fixture.overlays:
            _ = (project / name).write_text(text)
        cases.append(Scenario(f"generated/{fixture.name}", project, None))
    return tuple(cases)


def preview(binary: Path, case: Scenario, fmt: str, home: Path) -> tuple[bytes, bytes, int]:
    argv = [binary, COMMAND, "--from", "lando3", f"--format={fmt}"]
    env = {"HOME": str(home), "PATH": "/usr/bin:/bin", "LANDO_TELEMETRY": "0", "TERM": "dumb"}
    reply = subprocess.run(argv, cwd=case.project, env=env, capture_output=True, timeout=60)
    return reply.stdout, reply.stderr, reply.returncode


def record(binary: Path, case: Scenario, directory: Path, lane: str) -> None:
    home = directory / "home"
    home.mkdir(parents=True, exist_ok=True)
    before = snapshot(case.project)
    for fmt in FORMATS:
        out, err, code = preview(binary, case, fmt, home)
        _ = (directory / f"{lane}-{fmt}.stdout").write_bytes(out)
        _ = (directory / f"{lane}-{fmt}.stderr").write_bytes(err)
        _ = (directory / f"{lane}-{fmt}.exit").write_text(str(code))
    assert snapshot(case.project) == before, case.name
    assert not list(home.rglob("transaction.json")), case.name


def compare(directory: Path) -> str:
    equal = all(
        (directory / f"native-{fmt}.{part}").read_bytes() == (directory / f"reference-{fmt}.{part}").read_bytes()
        for fmt in FORMATS for part in ("exit", "stdout", "stderr")
    )
    if equal:
        return "equal"
    reply = (directory / "native-json.stdout").read_bytes()
    if json.loads(reply)["ok"] is False and json.loads(reply)["error"]["_tag"] in (
        "NotImplementedError", "NativeTranslationUnsupportedError",
    ):
        return "refused"
    return "wrong"


def main(mode: str, binary: Path, work: Path) -> int:
    if mode not in ("reference", "check"):
        raise SystemExit("expected reference or check")
    if mode == "reference":
        work.mkdir()

    def case_result(case: Scenario) -> tuple[str, str]:
        directory = work / "results" / case.name
        if mode == "reference" and case.source is not None:
            _ = shutil.copytree(case.source, case.project, symlinks=True)
        record(binary, case, directory, "reference" if mode == "reference" else "native")
        return case.name, "recorded" if mode == "reference" else compare(directory)

    with ThreadPoolExecutor(max_workers=6) as pool:
        results = dict(pool.map(case_result, scenarios(work)))
    counts = Counter((name.split("/", 1)[0], outcome) for name, outcome in results.items())
    _ = (work / f"{mode}.json").write_text(json.dumps(results, indent=2) + "\n")
    print(dict(sorted(counts.items())))
    if mode == "check":
        equal = sum(outcome == "equal" for outcome in results.values())
        return int(equal * 100 < 95 * len(results) or "wrong" in results.values())
    return 0


if __name__ == "__main__":
    if len(sys.argv) != 4:
        raise SystemExit("Usage: python3 -B -m acceptance.oracle.translate_preview reference|check BINARY LAB")
    raise SystemExit(main(sys.argv[1], Path(sys.argv[2]).resolve(strict=True), Path(sys.argv[3]).resolve()))
