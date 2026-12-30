#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
# Run: python3 -B init-skills.py /absolute/path/to/lando
"""A missing skill digest protects local edits just like a mismatched digest."""
from __future__ import annotations

from hashlib import sha256
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from typing import Final

SKILL: Final = Path(".agents/skills/lando/SKILL.md")
MARKER: Final = b"# lando-generated:lando:agent-skills:skill owner=lando%3Aagent-skills"


def verify(binary: Path, scratch: Path) -> None:
    edited = b"My local notes\n"
    old_pack = b"# An older managed pack\n"
    digest = sha256(old_pack).hexdigest().encode("ascii")
    for marker, contents, action in (
        (MARKER, edited, "conflict"),
        (MARKER + b" sha256=" + digest, edited, "conflict"),
        (MARKER + b" sha256=" + digest, old_pack, "update"),
        (b"", edited, "skip-adopted"),
    ):
        with TemporaryDirectory(dir=scratch) as directory:
            root = Path(directory)
            app = root / "project"
            skill = app / SKILL
            skill.parent.mkdir(parents=True)
            seed = marker + b"\n" + contents if marker else contents
            skill.write_bytes(seed)
            skill.chmod(0o640)
            before = skill.stat()
            env = {"HOME": str(root / "home"), "PATH": "/usr/bin:/bin", "LANDO_TELEMETRY": "0"}
            result = subprocess.run([binary, "init", "--agent-skills", "--format=json"], cwd=app, env=env,
                                    stdin=subprocess.DEVNULL, capture_output=True, timeout=25)
            assert result.returncode == 0 and not result.stderr, result
            skills = json.loads(result.stdout)["result"]["agentSkills"]
            assert skills == {"verb": "install", "appRoot": str(app), "entries": [
                {"id": "lando:agent-skills:skill", "path": SKILL.as_posix(), "action": action},
            ]}
            assert skill.stat().st_mode == before.st_mode
            if action == "update":
                assert skill.read_bytes() != seed
            else:
                assert skill.read_bytes() == seed and skill.stat().st_ino == before.st_ino
    print("Agent-skill init distinguishes legacy and edited conflicts, managed replacement, and adoption")


if __name__ == "__main__":
    with TemporaryDirectory(dir="/tmp/opencode", prefix="init-skills-") as folder:
        verify(Path(sys.argv[1]).resolve(strict=True), Path(folder))
