"""Run provider callers in a file- and network-isolated recorder fixture."""

from collections.abc import Sequence
from dataclasses import dataclass
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryFile
from threading import Thread
from typing import TypedDict

from request_engine import Engine
from request_trace import Request


@dataclass(frozen=True, slots=True)
class PinnedFile:
    name: str
    digest: str

    def seed(self, cache: Path, host: Path, *, reference: bool) -> bool:
        if not re.fullmatch(r"[0-9a-f]{64}", self.digest):
            return False
        source = cache / self.digest
        try:
            metadata = (source / "entry.json").read_bytes()
            record = json.loads(metadata)
            data = (source / "tree" / "file").read_bytes()
        except (FileNotFoundError, json.JSONDecodeError):
            return False
        if not isinstance(record, dict) or (record.get("kind"), record.get("id")) != ("file", self.digest):
            return False
        if sha256(data).hexdigest() != self.digest:
            return False
        if reference:
            target = host / "data" / "cache" / "sources" / "file" / self.digest
            (target / "tree").mkdir(parents=True, exist_ok=True)
            (target / "tree" / "file").write_bytes(data)
            (target / "entry.json").write_bytes(metadata)
        else:
            target = host / "acquisitions"
            target.mkdir(exist_ok=True)
            (target / self.digest).write_bytes(data)
        return True


class ProcessResult(TypedDict):
    exit: int | None
    stdout: str
    stderr: str


class Capture(ProcessResult):
    requests: list[Request]
    unhandled: list[str]


@dataclass(frozen=True, slots=True)
class Sandbox:
    cwd: Path
    env: dict[str, str]
    writable: Path

    def invoke(self, command: Sequence[str | Path]) -> ProcessResult:
        with TemporaryFile() as stdout, TemporaryFile() as stderr:
            try:
                result = subprocess.run(
                    ["bwrap", "--unshare-net", "--ro-bind", "/", "/", "--tmpfs", "/run",
                     "--dev", "/dev", "--proc", "/proc", "--bind", str(self.writable),
                     str(self.writable), "--die-with-parent", "--", *map(str, command)],
                    cwd=self.cwd, env=self.env, stdout=stdout, stderr=stderr, timeout=30,
                )
                code = result.returncode
            except subprocess.TimeoutExpired:
                code = None
            stdout.seek(0)
            stderr.seek(0)
            return {"exit": code, "stdout": stdout.read().decode(errors="replace"),
                    "stderr": stderr.read().decode(errors="replace")}


@dataclass(frozen=True, slots=True)
class AppliedInput:
    receipt: Path
    plan: Path


@dataclass(frozen=True, slots=True)
class Step:
    name: str
    argv: Sequence[str | Path]
    applied: AppliedInput | None = None


@dataclass(frozen=True, slots=True)
class Recorder:
    socket: Path
    completion: frozenset[str]
    docker: bool

    def capture(self, sandbox: Sandbox, steps: Sequence[Step]) -> dict[str, Capture]:
        """Keep fake resources across phases; never run a phase after a failed prerequisite."""
        results: dict[str, Capture] = {}
        with Engine(str(self.socket), self.completion, docker_api="1.48" if self.docker else None) as engine:
            server = Thread(target=engine.serve_forever, kwargs={"poll_interval": 0.01})
            server.start()
            try:
                for step in steps:
                    if step.applied is not None:
                        if not step.applied.receipt.exists():
                            break
                        receipt = json.loads(step.applied.receipt.read_text())
                        step.applied.plan.write_text(json.dumps(receipt["data"]))
                    count = len(engine.requests)
                    unknown = len(engine.unhandled)
                    result = sandbox.invoke(step.argv)
                    captured: Capture = {
                        **result, "requests": engine.requests[count:], "unhandled": engine.unhandled[unknown:],
                    }
                    results[step.name] = captured
                    if result["exit"] != 0 or captured["unhandled"]:
                        break
            finally:
                engine.shutdown()
                server.join()
                self.socket.unlink()
        return results
