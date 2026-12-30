#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""Crash actual conversion writes across all staged and published layer files."""
from __future__ import annotations

import json
import os
import select
import signal
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Final

from .translate_layers import DELETED, SOURCES, TARGETS, backup_name, committed, seed

ARGS: Final = ("app:config:translate", "--from", "lando3", "--write", "--format=json")
PRECOMMIT: Final = ("staging", *(backup_name(name, content) for name, content in SOURCES),
                    *(f"{index}.stage" for index in range(len(TARGETS))))
COMMITTING: Final = ("committing", *(name for _, name, _ in TARGETS), "recipe-removal", "recipe-removed", "generation")


@dataclass(frozen=True, slots=True)
class Batch:
    project: Path
    home: Path
    shim: Path

    def environment(self, stage: str | None = None) -> dict[str, str]:
        env = {"HOME": str(self.home), "PATH": "/usr/bin:/bin", "LANDO_TELEMETRY": "0"}
        if stage:
            env |= {"LD_PRELOAD": str(self.shim), "LANDO_INIT_CRASH": stage}
        return env


def authored(project: Path) -> tuple[tuple[str, bytes, int], ...]:
    return tuple(
        (name, (project / name).read_bytes(), (project / name).stat().st_mode & 0o777)
        for name, _ in SOURCES if (project / name).is_file()
    )


def verify_backups(project: Path) -> None:
    for name, original in SOURCES:
        backup = project / backup_name(name, original)
        if backup.exists():
            assert backup.read_bytes() == original.encode()
            assert backup.stat().st_mode & 0o777 == 0o600


def recovery(batch: Batch, writer: Path, reader: Path, stage: str) -> None:
    before = authored(batch.project)
    stopped = subprocess.run([writer, *ARGS], cwd=batch.project, env=batch.environment(stage),
                             capture_output=True, timeout=30)
    assert stopped.returncode == -signal.SIGKILL, (writer, stage, stopped)
    journal, = batch.home.rglob("transaction.json")
    assert json.loads(journal.read_bytes())["version"] == 3, journal
    if stage in (*PRECOMMIT, "committing"):
        assert authored(batch.project) == before
    if stage in ("recipe-removal", "recipe-removed", "generation"):
        verify_backups(batch.project)
    if stage == "recipe-removed":
        assert not (batch.project / DELETED).exists()
    read = subprocess.run([reader, "app:config", "--format=json"], cwd=batch.project, env=batch.environment(),
                          capture_output=True, timeout=30)
    if stage in PRECOMMIT:
        assert authored(batch.project) == before, read
        verify_backups(batch.project)
    else:
        assert read.returncode == 0, (writer, reader, stage, read)
        committed(batch.project)
    assert not journal.exists(), (writer, reader, stage, read)


def verify_edit(batch: Batch, binary: Path) -> None:
    # The first staged payload is durable, but the commit preconditions have not yet run.
    with subprocess.Popen([binary, *ARGS], cwd=batch.project, env=batch.environment("stop:0.stage"),
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE) as writer:
        try:
            assert writer.stderr is not None
            assert select.select([writer.stderr], [], [], 15)[0]
            assert writer.stderr.readline() == b"checkpoint\n"
            result = os.waitid(os.P_PID, writer.pid, os.WSTOPPED | os.WEXITED | os.WNOWAIT)
            assert result is not None and result.si_code == os.CLD_STOPPED, result
            _ = (batch.project / DELETED).write_text("name: concurrent-user-edit\n")
            before = authored(batch.project)
            writer.send_signal(signal.SIGCONT)
            out, _ = writer.communicate(timeout=15)
            assert writer.returncode == 1 and json.loads(out)["ok"] is False, out
            assert authored(batch.project) == before
            assert not list(batch.home.rglob("transaction.json"))
            verify_backups(batch.project)
        finally:
            if writer.poll() is None:
                writer.kill()


@dataclass(frozen=True, slots=True)
class BackupEdit:
    content: bytes | None = None
    mode: int | None = None


def refuse_tampered_removal_backup(batch: Batch, binaries: tuple[Path, Path], tamper: BackupEdit) -> None:
    writer, reader = binaries
    initial = next(content for name, content in SOURCES if name == DELETED)
    backup = batch.project / backup_name(DELETED, initial)
    stopped = subprocess.run([writer, *ARGS], cwd=batch.project,
                             env=batch.environment("recipe-removal"), capture_output=True, timeout=30)
    assert stopped.returncode == -signal.SIGKILL, stopped
    journal, = batch.home.rglob("transaction.json")
    pending = journal.read_bytes()
    before = authored(batch.project)
    assert (batch.project / DELETED).read_text() == initial
    assert backup.read_bytes() == initial.encode() and backup.stat().st_mode & 0o777 == 0o600

    if tamper.content is not None:
        _ = backup.write_bytes(tamper.content)
    if tamper.mode is not None:
        backup.chmod(tamper.mode)
    argv = [reader, "app:config", "--format=json"]
    refused = subprocess.run(argv, cwd=batch.project, env=batch.environment(), capture_output=True, timeout=30)
    assert refused.returncode == 1 and json.loads(refused.stdout)["error"]["_tag"] == "ManagedFileTransactionError", refused
    assert authored(batch.project) == before and journal.read_bytes() == pending

    backup.chmod(0o600)
    _ = backup.write_bytes(initial.encode())
    resumed = subprocess.run(argv, cwd=batch.project, env=batch.environment(), capture_output=True, timeout=30)
    assert resumed.returncode == 0 and not journal.exists(), resumed
    committed(batch.project)


def prepare(work: Path, shim: Path, name: str) -> Batch:
    root = work / name
    root.mkdir()
    project = root / "app"
    home = root / "home"
    home.mkdir()
    seed(project)
    return Batch(project, home, shim)


def verify(binaries: tuple[Path, ...]) -> None:
    with tempfile.TemporaryDirectory(dir="/tmp/opencode", prefix="translate-recovery-") as tmp:
        root = Path(tmp)
        shim = root / "interrupt.so"
        source = Path(__file__).with_name("init-crash.c")
        _ = subprocess.run(["cc", "-shared", "-fPIC", "-o", shim, source, "-ldl"], check=True)
        native = binaries[0]
        directions = [(native, native)]
        if len(binaries) > 1:
            directions.extend(((native, binaries[1]), (binaries[1], native)))
        for index, (writer, reader) in enumerate(directions):
            for stage in (*PRECOMMIT, *COMMITTING):
                recovery(prepare(root, shim, f"{index}-{stage}"), writer, reader, stage)
        for index, writer in enumerate(binaries):
            refuse_tampered_removal_backup(
                prepare(root, shim, f"{index}-changed-bytes"), (writer, native), BackupEdit(content=b"bad backup")
            )
            refuse_tampered_removal_backup(
                prepare(root, shim, f"{index}-changed-mode"), (writer, native), BackupEdit(mode=0o644)
            )
        verify_edit(prepare(root, shim, "concurrent-edit"), native)
    recovered = len(directions) * (len(PRECOMMIT) + len(COMMITTING))
    print(f"{recovered} conversion crash recoveries, {2 * len(binaries)} tampered backup refusals, and one concurrent edit passed")


if __name__ == "__main__":
    if len(sys.argv) not in (2, 3):
        raise SystemExit("Usage: python3 -B -m acceptance.oracle.translate_recovery NATIVE [REFERENCE]")
    verify(tuple(Path(path).resolve(strict=True) for path in sys.argv[1:]))
