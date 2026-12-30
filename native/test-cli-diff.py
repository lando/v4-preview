"""Compare native and reference CLIs across argv permutations.

Reports byte-and-status matches. Remaining differences are named, never normalized.
"""
from __future__ import annotations

import json
import os
import subprocess
import tempfile
from pathlib import Path

from fixtures import environment

ROOT = Path(__file__).resolve().parent
NATIVE = ROOT / "dist" / "lando"
REFERENCE = Path.home() / "projects/core4-worktrees/ts-oracle-main/core/dist/lando"


def cases() -> list[list[str]]:
    rows: list[list[str]] = [
        [], ["--help"], ["-h"], ["help"], ["help", "--all"], ["version"],
        ["meta:version"], ["-V"], ["-v"], ["--version"], ["version", "--"],
        ["version", "--help"], ["meta:version", "-h"], ["help", "version"],
        ["--version", "--format=json"], ["version", "--format", "yaml"],
        ["version", "--format", "table"], ["version", "--format", "ndjson"],
        ["-j", "version"], ["version", "--json"], ["version", "--json=core"],
        ["version", "--json=platform,core"], ["version", "--json=foo"],
        ["version", "--renderer", "json"], ["version", "--color", "never"],
        ["version", "--jq", "."], ["version", "--jq", ".core"],
        ["version", "--jq", "keys"], ["version", "--jq", ".result.core"],
        ["--format=json", "version"], ["version", "--format=json", "--color", "never"],
        ["--color=never", "version", "--format=json"],
        ["--help", "--version"], ["--version", "--help"], ["help", "-v"],
        ["plugin", "-h"], ["app", "--help"], ["--help", "app"],
        ["--version", "start"], ["version", "extra"], ["version", "--bad"],
        ["no-such-xyz"], ["--format", "json", "no-such-xyz"],
        ["startt"], ["startt", "--format=json"], ["strat", "-j"],
        ["recipes"], ["recipes", "--format=json"], ["recipes", "--format=yaml"],
        ["recipes", "--json"], ["recipes", "list"], ["recipes", "list", "--format=json"],
        ["--format=json", "recipes"], ["recipes", "--format=table"],
        ["completion", "-h"], ["help", "completion"], ["completion", "bash", "--format=json"],
        ["start", "-h"], ["app:start", "-h"], ["start", "--help"],
        ["--format=json", "--help", "start"], ["start", "--no-snapshot", "--help"],
        ["start", "--dry-run", "--format=json"],
        ["--format=json", "start", "--dry-run"],
        ["app:start", "--format=json", "--dry-run"],
        ["destroy", "--dry-run", "--format=json"],
        ["--format=json", "destroy", "--dry-run"],
        ["app:destroy", "--format=json", "--dry-run"],
        ["info", "--format=json"], ["--format=json", "info"], ["-j", "info"],
        ["app:info", "--json"], ["doctor", "--provider=docker", "--format=json"],
        ["--format=json", "doctor", "--provider=docker"],
        ["meta:doctor", "--provider", "docker", "--format=json"],
        ["app:cache:refresh", "--format=json"],
        ["--format=json", "app:cache:refresh"],
        ["-j", "app:cache:refresh"],
        ["app:config", "--format=json"], ["--format=json", "app:config"],
        ["app", "config", "--help"], ["help", "app:config"],
        ["templates", "-h"], ["scratch", "-h"], ["recipes", "-h"],
        ["help", "app"], ["help", "meta"], ["help", "plugin"],
        ["exec", "--help"], ["ssh", "--help"], ["shell", "--help"],
        ["logs", "--help"], ["stop", "--help"], ["restart", "--help"],
        ["rebuild", "--help"], ["poweroff", "--help"], ["setup", "--help"],
        ["list", "--help"], ["--", "--version"], ["--", "--format=json"],
        ["version", "--format=text", "--json=core"],
        ["version", "--format=yaml", "--json=core"],
        ["version", "--color", "bad"], ["version", "--renderer", "bad"],
        ["version", "--log-level", "bad"], ["version", "--format"],
        ["--format", "bad", "--version"], ["--bad"],
        ["app:config", "--format=ndjson"], ["app:config", "--sourc"],
        ["app:start", "--service"], ["app:start", "--no-service"],
        ["app:start", "--dry-run=1"], ["app:config", "-abc"],
    ]
    topics = "app apps meta plugin global recipes scratch agent snapshots sources storage templates"
    rows.extend(["help", topic] for topic in topics.split())
    catalog = json.loads((ROOT / "catalog.json").read_text())
    plugins = {row[0] for row in catalog["commands"]} - catalog["builtins"].keys()
    for name in sorted(plugins):
        rows.extend(([f"help", name], [name, "-h"], [name, "--help"], [name, "--json"]))
    for item in json.loads((ROOT / "recipe_catalog.json").read_text()):
        rows.append(["recipes:describe", item["id"], "--format=json"])
        rows.append(["--format=json", "recipes:describe", item["id"]])
    for item in json.loads((ROOT / "template_metadata.json").read_text()):
        name = item["template"]["id"]
        rows.append(["templates:describe", name])
        rows.append(["templates:describe", name, "--format=json"])
        rows.append(["--format=json", "templates:describe", name])
    builtins = [
        "version", "start", "stop", "restart", "rebuild", "destroy", "info",
        "exec", "ssh", "shell", "logs", "list", "poweroff", "setup", "recipes",
        "completion",
    ]
    for name in builtins:
        rows.append([name, "--help"])
        rows.append(["--help", name])
        rows.append(["help", name, "--format=json"])
        rows.append([name, "-h", "--color=never"])
    assert len(rows) >= 300
    return rows


def run(binary: Path, argv: list[str], env: dict[str, str], cwd: str) -> tuple[int, bytes, bytes]:
    p = subprocess.run([str(binary), *argv], cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                       timeout=20, capture_output=True)
    return p.returncode, p.stdout, p.stderr


def main() -> int:
    if not NATIVE.is_file() or not REFERENCE.is_file():
        raise SystemExit(f"missing binaries: {NATIVE} {REFERENCE}")
    probes = cases()
    matches = 0
    diffs: list[str] = []
    with tempfile.TemporaryDirectory(dir="/tmp/opencode") as tmp:
        env = environment(tmp)
        for argv in probes:
            n_code, n_out, n_err = run(NATIVE, argv, env, tmp)
            r_code, r_out, r_err = run(REFERENCE, argv, env, tmp)
            if n_code == r_code and n_out == r_out and n_err == r_err:
                matches += 1
                continue
            shown = " ".join(argv) or "(empty)"
            parts = [f"{shown}: status {n_code}/{r_code}"]
            if n_out != r_out:
                parts.append("stdout")
            if n_err != r_err:
                parts.append("stderr")
            diffs.append("; ".join(parts))
    print(f"cli-diff matches {matches}/{len(probes)}")
    for row in diffs:
        print(f"DIFF {row}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
