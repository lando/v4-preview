#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
# Run: python3 -B init-recovery.py /absolute/path/to/lando [...]
"""Recover interrupted Hugo init across native and reference transaction stages."""
from __future__ import annotations

import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from typing import Final

from init import ANSWERS, snapshot

HERE: Final = Path(__file__).resolve().parent
ARGS: Final = ["init", "project", "--recipe=hugo", "--name=shop", "--yes", "--format=json"]


@dataclass(frozen=True, slots=True)
class PeerRun:
    writer: Path
    reader: Path
    wrapper: Path
    scratch: Path


def verify(run: PeerRun, stage: str) -> None:
    """A writer killed before commit leaves the old project; a committing batch rolls forward."""
    with tempfile.TemporaryDirectory(dir=run.scratch) as folder:
        root = Path(folder)
        home = root / "home"
        home.mkdir()
        app = root / "project"
        app.mkdir()
        sentinel = app / "keep.txt"
        sentinel.write_bytes(b"preserve\n")
        before = sentinel.stat()
        initial = snapshot(app)
        env = {"HOME": str(home), "PATH": "/usr/bin:/bin", "LANDO_PROVIDER": "disabled",
               "LANDO_CONFIG__TELEMETRY__ENABLED": "false"}
        interrupted = subprocess.run([run.writer, *ARGS],
                                     env={**env, "LD_PRELOAD": str(run.wrapper), "LANDO_INIT_CRASH": stage},
                                     cwd=root, capture_output=True, timeout=30)
        assert interrupted.returncode == -signal.SIGKILL, interrupted
        starts_over = stage in ("staging", "0.stage")
        if starts_over or stage == "committing":
            assert snapshot(app) == initial
        if stage == "hugo.toml":
            assert (app / "hugo.toml").is_file() and not (app / ".lando.yml").exists()
        recovered = subprocess.run([run.reader, *ARGS], env=env, cwd=root, capture_output=True, timeout=30)
        if starts_over:
            assert recovered.returncode == 0 and json.loads(recovered.stdout)["ok"] is True, recovered
        else:
            assert recovered.returncode == 1 and not recovered.stderr, recovered
            assert json.loads(recovered.stdout)["error"]["_tag"] == "InitTargetExistsError", recovered
        expected = json.loads(ANSWERS.read_bytes())["hugo/default/json"]["files"]
        assert [entry for entry in snapshot(app) if entry["path"] != "keep.txt"] == expected
        assert sentinel.read_bytes() == b"preserve\n" and sentinel.stat().st_ino == before.st_ino
        assert not list(home.rglob("transaction.json"))
        print(f"{run.writer} -> {run.reader}: {stage}: recovered all eight files")


def refuse(run: PeerRun, fault: str) -> None:
    """A corrupt or inapplicable journal must not overwrite project data."""
    with tempfile.TemporaryDirectory(dir=run.scratch) as folder:
        root = Path(folder)
        home = root / "home"
        app = root / "project"
        home.mkdir()
        app.mkdir()
        (app / "keep.txt").write_bytes(b"keep\n")
        env = {"HOME": str(home), "PATH": "/usr/bin:/bin",
               "LANDO_CONFIG__TELEMETRY__ENABLED": "false"}
        crashed = subprocess.run([run.writer, *ARGS], cwd=root, capture_output=True, timeout=30,
                                 env={**env, "LD_PRELOAD": str(run.wrapper), "LANDO_INIT_CRASH": "hugo.toml"})
        assert crashed.returncode == -signal.SIGKILL, crashed
        journal, = home.rglob("transaction.json")
        match fault:
            case "unknown version":
                doc = json.loads(journal.read_bytes())
                doc["version"] = 999
                journal.write_text(json.dumps(doc), encoding="utf-8")
            case "foreign project":
                doc = json.loads(journal.read_bytes())
                doc["data"]["root"] = str(root / "other")
                journal.write_text(json.dumps(doc), encoding="utf-8")
            case "foreign file owner":
                os.chown(journal, 65534, -1)
            case "symlink":
                (app / "hugo.toml").unlink()
                (app / "hugo.toml").symlink_to("keep.txt")
            case "edit":
                edited = app / "edited"
                edited.write_bytes(b"user edit\n")
                edited.replace(app / "hugo.toml")
            case _:
                raise AssertionError(fault)
        prior = snapshot(app)
        persisted = journal.read_bytes()
        rejected = subprocess.run([run.reader, *ARGS], cwd=root, env=env, capture_output=True, timeout=30)
        assert rejected.returncode == 1, rejected
        assert json.loads(rejected.stdout)["error"]["_tag"] == "ManagedFileTransactionError", rejected
        assert snapshot(app) == prior and journal.read_bytes() == persisted
        print(f"{fault}: Lando preserved the project and its journal")


def verify_removal(run: PeerRun, damage: str) -> None:
    """Pending removal is safe only while the original bytes have a private backup."""
    with tempfile.TemporaryDirectory(dir=run.scratch) as folder:
        root = Path(folder)
        home = root / "home"
        app = root / "app"
        home.mkdir()
        app.mkdir()
        source = app / ".lando.recipe.yml"
        original = b"recipe: lamp\nconfig:\n  php: '8.2'\n  webroot: web\n"
        source.write_bytes(original)
        source.chmod(0o640)
        (app / ".lando.yml").write_bytes(b"name: demo\nservices:\n  cache:\n    type: redis:7\n")
        env = {"HOME": str(home), "PATH": "/usr/bin:/bin", "LANDO_TELEMETRY": "0"}
        interrupted = subprocess.run(
            [run.writer, "app:config:translate", "--from", "lando3", "--write", "--format=json"],
            env={**env, "LD_PRELOAD": str(run.wrapper), "LANDO_INIT_CRASH": "recipe-removal"},
            cwd=app, capture_output=True, timeout=30,
        )
        assert interrupted.returncode == -signal.SIGKILL, interrupted
        backup, = app.glob(".lando.recipe.yml.bak.*")
        journal, = home.rglob("transaction.json")
        assert backup.read_bytes() == original and backup.stat().st_mode & 0o777 == 0o600
        match damage:
            case "none":
                pass
            case "mode":
                backup.chmod(0o644)
            case "content":
                backup.write_bytes(b"wrong bytes\n")
            case _:
                raise AssertionError(damage)
        before = snapshot(app)
        pending = journal.read_bytes()
        lint = subprocess.run([run.reader, "app:config:lint", "--format=json"], env=env,
                              cwd=app, capture_output=True, timeout=30)
        assert lint.returncode == 1 and json.loads(lint.stdout)["result"]["violations"][0]["reason"] == "ManagedFileTransactionError"
        assert snapshot(app) == before and journal.read_bytes() == pending
        recovered = subprocess.run([run.reader, "app:config", "--format=json"], env=env,
                                   cwd=app, capture_output=True, timeout=30)
        if damage == "none":
            assert recovered.returncode == 0 and not source.exists() and not journal.exists(), recovered
            assert backup.read_bytes() == original and backup.stat().st_mode & 0o777 == 0o600
        else:
            assert recovered.returncode == 1, recovered
            error = json.loads(recovered.stdout)["error"]
            assert error["_tag"] == "ManagedFileTransactionError" and str(source) in error["message"] and str(backup) in error["message"]
            assert snapshot(app) == before and journal.read_bytes() == pending
        print(f"reference removal, backup {damage}: native recovered safely")


if __name__ == "__main__":
    if len(sys.argv) not in (2, 3):
        raise SystemExit("Usage: init-recovery.py NATIVE [REFERENCE]")
    with tempfile.TemporaryDirectory(dir="/tmp/opencode", prefix="init-recovery-") as folder:
        scratch = Path(folder)
        wrapper = scratch / "interrupt.so"
        subprocess.run(["cc", "-shared", "-fPIC", "-o", wrapper, HERE / "init-crash.c", "-ldl"], check=True)
        native = Path(sys.argv[1]).resolve(strict=True)
        stages = ("staging", "0.stage", "committing", "hugo.toml", ".lando.yml", "generation")
        for stage in stages:
            verify(PeerRun(native, native, wrapper, scratch), stage)
        for fault in ("unknown version", "foreign project", "symlink", "edit"):
            refuse(PeerRun(native, native, wrapper, scratch), fault)
        if os.geteuid() == 0:
            refuse(PeerRun(native, native, wrapper, scratch), "foreign file owner")
        if len(sys.argv) == 3:
            reference = Path(sys.argv[2]).resolve(strict=True)
            for stage in stages:
                verify(PeerRun(reference, native, wrapper, scratch), stage)
                verify(PeerRun(native, reference, wrapper, scratch), stage)
            for damage in ("none", "mode", "content"):
                verify_removal(PeerRun(reference, native, wrapper, scratch), damage)
