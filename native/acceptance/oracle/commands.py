#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""Run the catalog offline against a compiled reference.

  python3 native/acceptance/oracle/commands.py NATIVE [REFERENCE [REPORT.json]]

Remove cases from commands-known.txt when they match. New differences and stale
exceptions fail the run. A wrong success fails even for a known case.
"""
from __future__ import annotations

import base64
from hashlib import sha256
import json
import re
import stat
import subprocess
import sys
import tempfile
from time import monotonic_ns, time_ns
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass, replace
from functools import cache
from pathlib import Path
from typing import Final, Literal
from uuid import UUID

HERE: Final = Path(__file__).resolve().parent
KNOWN: Final = HERE / "commands-known.txt"
REFERENCE: Final = HERE.parents[3] / "ts-oracle-main/core/dist/lando"
TIMESTAMP: Final = re.compile(rb"\d{4}-\d\d-\d\dT[\d:.]+Z")
INIT_GENERATIONS: Final = "home/.local/share/lando/managed-files"
INIT_DURATION: Final = re.compile(
    r"^((?:\[render\] ✓ complete:|▶ Initialized )[^\n]*) \((\d+ms|\d+(?:\.\d+)?s)\)$", re.MULTILINE,
)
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


@dataclass(frozen=True, slots=True)
class Run:
    observed: Observation
    comparable: Observation
    init_ids: tuple[str, ...] = ()


class InitVarianceError(Exception):
    """A field expected to vary across successful init runs failed validation."""


def init_uuid(value: str) -> str:
    parsed = UUID(value)
    if parsed.version != 4 or str(parsed) != value:
        raise InitVarianceError(f"Expected a canonical UUIDv4, got {value!r}")
    return value


@dataclass(frozen=True, slots=True)
class InitWindow:
    cwd: Path
    started_ns: int
    ended_ns: int
    duration_ms: int


def compare_init_success(raw: Observation, fmt: Format, window: InitWindow) -> Run:
    cwd = window.cwd.resolve()
    path = f"{INIT_GENERATIONS}/{cwd.name}-{sha256(bytes(cwd)).hexdigest()}/generation"
    found = [entry for entry in raw.files if entry.path == path]
    if len(found) != 1:
        raise InitVarianceError(f"Expected one generation file for the observed project: {path}")
    generation = found[0]
    body = base64.b64decode(generation.data, validate=True).decode("ascii")
    token = init_uuid(body.removesuffix("\n"))
    modified = (cwd.parent / path).lstat().st_mtime_ns
    if body != f"{token}\n" or not window.started_ns <= modified <= window.ended_ns:
        raise InitVarianceError("The init generation file was not freshly published")
    files = tuple(
        replace(entry, path=f"{INIT_GENERATIONS}/<APP-KEY>/generation",
                data=base64.b64encode(b"<UUIDv4>\n").decode()) if entry == generation else entry
        for entry in raw.files
    )
    if fmt == "json":
        receipt = init_uuid(json.loads(raw.stdout)["result"]["receipt"]["id"])
        if raw.stdout.count(receipt) != 1:
            raise InitVarianceError("Expected the init receipt UUID exactly once")
        return Run(raw, replace(raw, files=files, stdout=raw.stdout.replace(receipt, "<UUIDv4>", 1)), (token, receipt))

    marks = list(INIT_DURATION.finditer(raw.stderr))
    if len(marks) != 2 or not marks[0][1].startswith("[render]") or not marks[1][1].startswith("▶"):
        raise InitVarianceError("Expected render and total durations in init progress")
    durations = [int(mark[2][:-2]) if mark[2].endswith("ms") else float(mark[2][:-1]) * 1000 for mark in marks]
    if not 0 <= durations[0] <= durations[1] <= window.duration_ms + 50:
        raise InitVarianceError(f"Init durations are outside the measured invocation: {durations}")
    stderr = INIT_DURATION.sub(r"\1 (<elapsed>)", raw.stderr)
    return Run(raw, replace(raw, files=files, stderr=stderr), (token,))


@cache
def identity(binary: Path) -> tuple[bytes, bytes, bytes]:
    own = binary.read_bytes()
    return own, sha256(own).hexdigest().encode(), str(len(own)).encode()


def snapshot(root: Path, binary: Path) -> tuple[Entry, ...]:
    """Each CLI installs itself, so its own bytes, digest and size are named instead of compared."""
    own, digest, size = identity(binary)
    entries = []
    for path in sorted(root.rglob("*")):
        mode = path.lstat().st_mode
        if stat.S_ISLNK(mode):
            data = bytes(path.readlink())
        elif stat.S_ISREG(mode):
            data = path.read_bytes()
        else:
            continue
        if data == own:
            data = b"<THIS BINARY>"
        elif path.name == "record.json":
            data = data.replace(digest, b"<THIS SHA256>").replace(b'"size": ' + size, b'"size": <THIS SIZE>')
        data = data.replace(bytes(root), b"<R>")
        entries.append(Entry(path.relative_to(root).as_posix(), mode, base64.b64encode(data).decode()))
    return tuple(entries)


def offline(command: str, binary: Path, root: Path) -> list[str]:
    """Under `unshare -cn` the root directory belongs to nobody, which no installer may trust.

    The two commands that place an executable run in a namespace whose root they can judge.
    """
    if command not in ("meta:install", "meta:update"):
        return ["unshare", "-cn"]
    return ["bwrap", "--unshare-user", "--unshare-net", "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin",
            "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "--ro-bind", "/etc", "/etc",
            "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--ro-bind", str(binary.parent), str(binary.parent),
            "--bind", str(root), str(root)]


def run(binary: Path, probe: Probe, root: Path) -> Run:
    root.mkdir()
    home = root / "home"
    home.mkdir()
    cwd = root / "app"
    cwd.mkdir()
    if probe.context == "app":
        (cwd / ".lando.yml").write_text(APP + (REDACTION_FIXTURE if probe.config_source else ""))
    env = {"HOME": str(home), "PATH": "/usr/bin:/bin", "LANDO_TELEMETRY": "0", "LANG": "C.UTF-8", "TERM": "dumb"}
    argv = [*offline(probe.command, binary, root), str(binary), probe.command]
    if probe.format == "json":
        argv.append("--format=json")
    if probe.config_source:
        argv.append(f"--source={probe.config_source}")
    started, elapsed = time_ns(), monotonic_ns()
    proc = subprocess.run(argv, cwd=cwd, env=env, capture_output=True, timeout=60, stdin=subprocess.DEVNULL)
    ended, duration_ms = time_ns(), (monotonic_ns() - elapsed) // 1_000_000

    def normalize(data: bytes) -> str:
        if probe.command == "meta:shellenv" and binary.name == "lando":
            data = data.replace(bytes(binary.parent), b"<INSTALL>")
        data = TIMESTAMP.sub(b"<T>", data.replace(bytes(root), b"<R>"))
        return data.decode(errors="surrogateescape")

    raw = Observation(proc.returncode, normalize(proc.stdout), normalize(proc.stderr), snapshot(root, binary))
    if probe.command == "apps:init" and proc.returncode == 0:
        return compare_init_success(raw, probe.format, InitWindow(cwd, started, ended, duration_ms))
    return Run(raw, raw)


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
    if (probe.command in ("meta:bun", "meta:x") and native.code == 2
            and native.files == reference.files and "NativeBunUnavailableError" in native.stderr):
        return "intentional:no-bun-runtime"
    if probe.command == "meta:uninstall" and reference.code == native.code == 1 and reference.files == native.files:
        return "not-yours:net"
    if (native.code, native.stdout, native.stderr) == (reference.code, reference.stdout, reference.stderr):
        return "files"
    output = native.stdout + native.stderr
    if native.code != 0 and ("NotImplementedError" in output or "NativeUnsupportedError" in output
                             or "unavailable in the native preview" in output):
        return "refused"
    if native.code == 0:
        return "wrong-success"
    return "wrong-error"


def main(native: Path, reference: Path, report: Path | None) -> int:
    subprocess.run(["unshare", "-cn", "true"], check=True)
    catalog = json.loads((HERE.parents[1] / "catalog.json").read_text())["commandsMeta"]
    jobs = [Probe(command, context, style) for command in sorted(catalog)
            for context in ("app", "empty") for style in ("json", "text")]
    jobs.extend(Probe("app:config", "app", "json", source) for source in ("resolved", "raw", "merged"))
    known = set(KNOWN.read_text().splitlines())
    counts: Counter[str] = Counter()
    differences: dict[str, str] = {}
    rows = {}
    init_ids: set[str] = set()
    with tempfile.TemporaryDirectory(prefix="commands-", dir="/tmp") as directory:
        scratch = Path(directory)
        subprocess.run([*offline("meta:install", native, scratch), "true"], check=True)

        def observe(probe: Probe) -> tuple[Run, Run]:
            root = scratch / probe.key().replace(":", "-")  # no installer puts a directory with a colon on PATH
            root.mkdir(parents=True)
            return run(reference, probe, root / "ref"), run(native, probe, root / "nat")

        with ThreadPoolExecutor(6) as pool:
            for probe, (ref, nat) in zip(jobs, pool.map(observe, jobs), strict=True):
                verdict = compare(probe, ref.comparable, nat.comparable)
                for identity in (*ref.init_ids, *nat.init_ids):
                    if identity in init_ids:
                        raise InitVarianceError(f"Reused init receipt or generation UUID: {identity}")
                    init_ids.add(identity)
                key = probe.key()
                counts[verdict] += 1
                rows[key] = {"verdict": verdict, "reference": asdict(ref.observed), "native": asdict(nat.observed)}
                if verdict != "equal" and not verdict.startswith(("intentional:", "not-yours:")):
                    differences[key] = verdict
    if report is not None:
        report.write_text(json.dumps(rows) + "\n")
    print(dict(sorted(counts.items())))
    for row in sorted(differences.keys() - known):
        print(f"new: {row} {differences[row]}")
    for row in sorted(known - differences.keys()):
        print(f"remove or inspect: {row}")
    for row in sorted(key for key in known & differences.keys() if differences[key] == "wrong-success"):
        print(f"wrong success: {row}")
    return int(known != differences.keys() or counts["wrong-success"] > 0 or counts["secret-leak"] > 0)


if __name__ == "__main__":
    if len(sys.argv) not in (2, 3, 4):
        sys.exit(__doc__)
    sys.exit(main(Path(sys.argv[1]).resolve(strict=True),
                  (Path(sys.argv[2]) if len(sys.argv) > 2 else REFERENCE).resolve(strict=True),
                  Path(sys.argv[3]) if len(sys.argv) > 3 else None))
