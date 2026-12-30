#!/usr/bin/env python3
"""Ladder lifecycle stage adapter: run lifecycle.py with the binary under test.

The engine home must be supplied with ``--engine-home`` or
``LANDO_LADDER_ENGINE_HOME``. The lifecycle judge creates its own disposable
app through recipe init, so corpus recipe apps map directly to their recipe
profile; extended fixture apps have no lifecycle profile and are reported as
``absent`` with that reason, never skipped.
"""

import argparse
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

import common

LIFECYCLE = common.ACCEPTANCE / "lifecycle.py"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", required=True, type=Path)
    parser.add_argument("--corpus", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--engine-home", type=Path, default=os.environ.get("LANDO_LADDER_ENGINE_HOME"))
    args = parser.parse_args()
    corpus, _ = common.load_corpus(args.corpus)
    binary = args.binary.resolve()
    entries = {}
    if not binary.is_file():
        for app in corpus["apps"]:
            entries[app["name"]] = common.entry_for("error", "adapter-error", f"binary not found: {binary}")
        common.write_result(args.out, "lifecycle", {"binary": str(binary), "sha256": None}, entries)
        return 0
    engine_home = Path(args.engine_home).resolve() if args.engine_home else None
    recipe_apps = {}
    for app in corpus["apps"]:
        if app.get("kind") == "recipe" and app.get("recipe"):
            recipe_apps[app["recipe"]] = app["name"]
        else:
            entries[app["name"]] = common.entry_for(
                "absent", "absent", "lifecycle judge has no recipe profile for extended fixture apps"
            )
    if engine_home is None:
        for name in recipe_apps.values():
            entries[name] = common.entry_for(
                "absent", "absent", "no engine home supplied (set --engine-home or LANDO_LADDER_ENGINE_HOME)"
            )
        common.write_result(args.out, "lifecycle", common.candidate_info(binary), entries)
        return 0
    if not recipe_apps:
        common.write_result(args.out, "lifecycle", common.candidate_info(binary), entries)
        return 0
    with tempfile.TemporaryDirectory(prefix="ladder-lifecycle-") as temp:
        report_path = Path(temp) / "lifecycle.json"
        proc = subprocess.run(
            [
                sys.executable, "-B", str(LIFECYCLE),
                "--binary", str(binary),
                "--home", str(engine_home),
                "--recipes", ",".join(sorted(recipe_apps)),
                "--out", str(report_path),
            ],
            cwd=common.REPO,
            capture_output=True,
            text=True,
            timeout=3600,
        )
        report = json.loads(report_path.read_text()) if report_path.is_file() else None
    for recipe, name in recipe_apps.items():
        if report is None:
            entries[name] = common.entry_for(
                "error", "adapter-error",
                f"lifecycle.py exited {proc.returncode} without a report: {proc.stderr.strip()[:300]}",
            )
            continue
        row = (report.get("apps") or {}).get(f"acc-{recipe}")
        if row is None:
            entries[name] = common.entry_for("error", "adapter-error", "lifecycle report has no row for app")
        elif row.get("pass"):
            entries[name] = common.entry_for("equal", "equal")
        else:
            entries[name] = common.entry_for(
                "different", "wrong-exit-0", str(row.get("error") or "lifecycle judge failed")
            )
    common.write_result(args.out, "lifecycle", common.candidate_info(binary), entries)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
