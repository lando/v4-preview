#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""Run the catalog offline against a compiled reference.

  python3 native/acceptance/oracle/commands.py NATIVE [REFERENCE]

Remove cases from commands-known.txt when they match. New differences and stale
exceptions fail the run. A wrong success fails even for a known case.
"""
from __future__ import annotations

import base64
import json
import re
import stat
import subprocess
import sys
import tempfile
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass, replace
from pathlib import Path
from typing import Final, Literal

HERE: Final = Path(__file__).resolve().parent
SCRATCH: Final = Path("/tmp/opencode/bl-cli")
REPORT: Final = SCRATCH / "commands.json"
KNOWN: Final = HERE / "commands-known.txt"
REFERENCE: Final = HERE.parents[3] / "ts-oracle-main/core/dist/lando"
TIMESTAMP: Final = re.compile(rb"\d{4}-\d\d-\d\dT[\d:.]+Z")
APP: Final = """\
name: demo
services:
  web:
    type: node:22
  db:
    type: postgres
tooling:
  lint:
    service: web
    cmd: echo lint
"""
Context = Literal["app", "empty"]
Format = Literal["json", "text"]
ConfigSource = Literal["resolved", "raw", "merged"]
REDACTION_FIXTURE: Final = """\
x-data:
  pin: synthetic-pin-value
  pwd: synthetic-pwd-value
  pinned: keep-pinned
  pwdless: keep-pwdless
"""
CANARIES: Final = ("synthetic-pin-value", "synthetic-pwd-value")


@dataclass(frozen=True, slots=True)
class Probe:
    command: str
    context: Context
    format: Format
    config_source: ConfigSource | None = None

    def key(self) -> str:
        if self.config_source:
            return f"{self.command}/redaction/{self.config_source}/{self.format}"
        return f"{self.command}/{self.context}/{self.format}"


@dataclass(frozen=True, slots=True)
class Entry:
    path: str
    mode: int
    data: str


@dataclass(frozen=True, slots=True)
class Observation:
    code: int
    stdout: str
    stderr: str
    files: tuple[Entry, ...]


def snapshot(root: Path) -> tuple[Entry, ...]:
    entries = []
    for path in sorted(root.rglob("*")):
        mode = path.lstat().st_mode
        if stat.S_ISLNK(mode):
            data = bytes(path.readlink())
        elif stat.S_ISREG(mode):
            data = path.read_bytes()
        else:
            continue
        data = data.replace(bytes(root), b"<R>")
        entries.append(Entry(path.relative_to(root).as_posix(), mode, base64.b64encode(data).decode()))
    return tuple(entries)


def run(binary: Path, probe: Probe, root: Path) -> Observation:
    root.mkdir()
    home = root / "home"
    home.mkdir()
    cwd = root / "app"
    cwd.mkdir()
    if probe.context == "app":
        (cwd / ".lando.yml").write_text(APP + (REDACTION_FIXTURE if probe.config_source else ""))
    env = {"HOME": str(home), "PATH": "/usr/bin:/bin", "LANDO_TELEMETRY": "0", "LANG": "C.UTF-8", "TERM": "dumb"}
    argv = ["unshare", "-cn", str(binary), probe.command]
    if probe.format == "json":
        argv.append("--format=json")
    if probe.config_source:
        argv.append(f"--source={probe.config_source}")
    proc = subprocess.run(argv, cwd=cwd, env=env, capture_output=True, timeout=60, stdin=subprocess.DEVNULL)

    def normalize(data: bytes) -> str:
        if probe.command == "meta:shellenv" and binary.name == "lando":
            data = data.replace(bytes(binary.parent), b"<INSTALL>")
        data = TIMESTAMP.sub(b"<T>", data.replace(bytes(root), b"<R>"))
        return data.decode(errors="surrogateescape")

    return Observation(proc.returncode, normalize(proc.stdout), normalize(proc.stderr), snapshot(root))


def compare(probe: Probe, reference: Observation, native: Observation) -> str:
    if probe.config_source:
        if any(canary in native.stdout + native.stderr for canary in CANARIES):
            return "secret-leak"
        stdout = reference.stdout
        for name, canary in zip(("pin", "pwd"), CANARIES, strict=True):
            expected = f'"{name}":"{canary}"'
            if stdout.count(expected) != 1:
                return "redaction-reference-changed"
            stdout = stdout.replace(expected, f'"{name}":"[redacted]"')
        if native == replace(reference, stdout=stdout):
            return "intentional:x-data.pin+x-data.pwd"
    if native == reference:
        return "equal"
    if (native.code, native.stdout, native.stderr) == (reference.code, reference.stdout, reference.stderr):
        return "files"
    output = native.stdout + native.stderr
    if native.code != 0 and ("NotImplementedError" in output or "NativeUnsupportedError" in output
                             or "unavailable in the native preview" in output):
        return "refused"
    if native.code == 0:
        return "wrong-success"
    return "wrong-error"


def main(native: Path, reference: Path) -> int:
    subprocess.run(["unshare", "-cn", "true"], check=True)
    catalog = json.loads((HERE.parents[1] / "catalog.json").read_text())["commandsMeta"]
    jobs = [Probe(command, context, style) for command in sorted(catalog)
            for context in ("app", "empty") for style in ("json", "text")]
    jobs.extend(Probe("app:config", "app", "json", source) for source in ("resolved", "raw", "merged"))
    known = set(KNOWN.read_text().splitlines())
    SCRATCH.mkdir(parents=True, exist_ok=True)
    counts: Counter[str] = Counter()
    differences: dict[str, str] = {}
    rows = {}
    with tempfile.TemporaryDirectory(prefix="commands-", dir=SCRATCH) as directory:
        scratch = Path(directory)

        def observe(probe: Probe) -> tuple[Observation, Observation]:
            root = scratch / probe.key()
            root.mkdir(parents=True)
            return run(reference, probe, root / "ref"), run(native, probe, root / "nat")

        with ThreadPoolExecutor(6) as pool:
            for probe, (ref, nat) in zip(jobs, pool.map(observe, jobs), strict=True):
                verdict = compare(probe, ref, nat)
                key = probe.key()
                counts[verdict] += 1
                rows[key] = {"verdict": verdict, "reference": asdict(ref), "native": asdict(nat)}
                if verdict not in ("equal", "intentional:x-data.pin+x-data.pwd"):
                    differences[key] = verdict
    REPORT.write_text(json.dumps(rows) + "\n")
    print(dict(sorted(counts.items())))
    for row in sorted(differences.keys() - known):
        print(f"new: {row} {differences[row]}")
    for row in sorted(known - differences.keys()):
        print(f"remove or inspect: {row}")
    for row in sorted(key for key in known & differences.keys() if differences[key] == "wrong-success"):
        print(f"wrong success: {row}")
    return int(known != differences.keys() or counts["wrong-success"] > 0 or counts["secret-leak"] > 0)


if __name__ == "__main__":
    if len(sys.argv) not in (2, 3):
        sys.exit(__doc__)
    sys.exit(main(Path(sys.argv[1]).resolve(strict=True),
                  (Path(sys.argv[2]) if len(sys.argv) == 3 else REFERENCE).resolve(strict=True)))
