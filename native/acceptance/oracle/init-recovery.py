#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
# Run: python3 -B init-recovery.py /absolute/path/to/lando [...]
"""Interrupt Hugo init just after its first publication, through real filesystem I/O."""
from __future__ import annotations

import json
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
from typing import Final

from init import ANSWERS, snapshot

HERE: Final = Path(__file__).resolve().parent
ARGS: Final = ["init", "project", "--recipe=hugo", "--name=shop", "--yes", "--format=json"]


def verify(binary: Path, wrapper: Path, scratch: Path) -> None:
    """The next normal invocation must recover the scaffold before reporting the conflict."""
    with tempfile.TemporaryDirectory(dir=scratch) as folder:
        root = Path(folder)
        home = root / "home"
        home.mkdir()
        app = root / "project"
        app.mkdir()
        sentinel = app / "keep.txt"
        sentinel.write_bytes(b"preserve\n")
        before = sentinel.stat()
        env = {"HOME": str(home), "PATH": "/usr/bin:/bin", "LANDO_PROVIDER": "disabled",
               "LANDO_CONFIG__TELEMETRY__ENABLED": "false"}
        interrupted = subprocess.run([binary, *ARGS], env={**env, "LD_PRELOAD": str(wrapper)},
                                     cwd=root, capture_output=True, timeout=30)
        assert interrupted.returncode == -signal.SIGKILL, interrupted
        assert (app / "hugo.toml").is_file() and not (app / ".lando.yml").exists()
        recovered = subprocess.run([binary, *ARGS], env=env, cwd=root, capture_output=True, timeout=30)
        assert recovered.returncode == 1 and not recovered.stderr, recovered
        assert json.loads(recovered.stdout)["error"]["_tag"] == "InitTargetExistsError", recovered
        expected = json.loads(ANSWERS.read_bytes())["hugo/default/json"]["files"]
        assert [entry for entry in snapshot(app) if entry["path"] != "keep.txt"] == expected
        assert sentinel.read_bytes() == b"preserve\n" and sentinel.stat().st_ino == before.st_ino
        print(f"{binary}: SIGKILL after hugo.toml, next init recovered all eight files")


if __name__ == "__main__":
    if len(sys.argv) < 2:
        raise SystemExit(__doc__)
    with tempfile.TemporaryDirectory(dir="/tmp/opencode", prefix="init-recovery-") as folder:
        scratch = Path(folder)
        wrapper = scratch / "interrupt.so"
        subprocess.run(["cc", "-shared", "-fPIC", "-o", wrapper, HERE / "init-crash.c", "-ldl"], check=True)
        for path in sys.argv[1:]:
            verify(Path(path).resolve(strict=True), wrapper, scratch)
