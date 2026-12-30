#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
# Run: python3 -B migrate.py NATIVE [REFERENCE]
"""Check the bundled migration command without inventing a recipe history."""
from __future__ import annotations

from base64 import b64decode
from pathlib import Path
import json
import subprocess
import sys
import tempfile
from typing import Final

from init import ANSWERS, snapshot

COMMAND: Final = "app:config:migrate"


def verify(binaries: tuple[Path, ...]) -> None:
    files = json.loads(ANSWERS.read_bytes())["lamp/default/json"]["files"]
    fixture = next(row["content"] for row in files if row["path"] == ".lando.yml")
    current = b64decode(fixture).decode()
    old = current.replace("0.1.0", "0.0.1")
    cases = (
        ("current", current, "--dry-run", "noMutation", "already-current"),
        ("old", old, "--yes", "noMutation", "missing-old-snapshot"),
        ("includes", current + "includes: [./do-not-read.yml]\n", "--dry-run", "blocked", "includes-present"),
        ("collision", current.replace("\n  version:", "\n  services: {appserver: database}\n  version:"),
         "--dry-run", "blocked", "invalid-service-map"),
        ("foreign", current.replace("sourceKind: bundled", "sourceKind: local"), "--yes", "error", "identity-mismatch"),
        ("unknown", current.replace("id: lamp", "id: other").replace("recipeId: lamp", "recipeId: other"),
         "--yes", "error", "unknown-recipe"),
        ("legacy", "recipe: lamp\n", "--dry-run", "blocked", "invalid-provenance"),
        ("programmatic", current, "--yes", "blocked", "programmatic-landofile"),
    )
    with tempfile.TemporaryDirectory(dir="/tmp/opencode", prefix="migrate-") as folder:
        root = Path(folder)
        for label, content, flag, key, expected in cases:
            app = root / label
            app.mkdir()
            (app / ".lando.yml").write_text(content, encoding="utf-8")
            if label == "programmatic":
                (app / ".lando.ts").write_text("throw Error('must not execute')\n", encoding="utf-8")
            expected_files = snapshot(app)
            canonical = None
            for index, binary in enumerate(binaries):
                home = root / f"home-{index}"
                home.mkdir(exist_ok=True)
                result = subprocess.run([binary, COMMAND, flag, "--format=json"], cwd=app,
                                        env={"HOME": str(home), "PATH": "/usr/bin:/bin", "LANDO_TELEMETRY": "0"},
                                        capture_output=True, timeout=30)
                assert not result.stderr, result
                doc = json.loads(result.stdout)
                if key == "error":
                    assert result.returncode == 1 and doc["error"]["reason"] == expected, result
                elif key == "blocked":
                    assert result.returncode == 0 and doc["result"]["blocked"]["reason"] == expected, result
                else:
                    assert result.returncode == 0 and doc["result"]["noMutation"] == expected, result
                assert snapshot(app) == expected_files and not list(home.rglob("transaction.json"))
                if canonical is not None:
                    assert doc == canonical, (label, canonical, doc)
                canonical = doc
    print(f"{len(cases)} bundled recipe migration outcomes preserved authored files")


if __name__ == "__main__":
    if len(sys.argv) not in (2, 3):
        raise SystemExit("Usage: migrate.py NATIVE [REFERENCE]")
    verify(tuple(Path(path).resolve(strict=True) for path in sys.argv[1:]))
