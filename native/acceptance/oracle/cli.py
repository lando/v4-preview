#!/usr/bin/env python3
"""Catalog CLI oracle: every command's help and flag errors against a stored reference answer.

  cli.py generate BIN   rewrite cli.json from BIN (the TypeScript CLI)
  cli.py check BIN      compare native BIN with the stored answers

A difference listed in cli-known.txt is allowed only when native refuses that
command by name. An unlisted difference is wrong. A listed case that matches
must be removed, so the list only shrinks.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
NATIVE_ROOT = HERE.parents[1]
CATALOG = json.loads((NATIVE_ROOT / "catalog.json").read_text())
STORE = HERE / "cli.json"
KNOWN = {line.strip() for line in (HERE / "cli-known.txt").read_text().splitlines() if line.strip()}
VERSION = re.compile(r"4\.0\.0-dev\+[A-Za-z0-9.+-]+")
REPORT_DIR = re.compile(r"^(?P<field>logsDir|cacheDir): (?P<path>[^\r\n]+)$", re.MULTILINE)
STORED_REPORT_ROOT = re.compile(
    r"^logsDir: (?P<root>/tmp/opencode/tmp[a-z0-9_]{8})/cache/logs\n"
    r"cacheDir: (?P=root)/cache$", re.MULTILINE,
)


class FixturePathError(Exception):
    """The command reported a cache or log directory outside its fixture."""


def environment(root: Path) -> dict[str, str]:
    home = root / "home"
    home.mkdir()
    return {
        "HOME": str(home),
        "PATH": "/usr/bin:/bin",
        "TMPDIR": str(root),
        "NO_COLOR": "1",
        "LANG": "C.UTF-8",
        "LANDO_USER_CONF_ROOT": str(root / "conf"),
        "LANDO_USER_DATA_ROOT": str(root / "data"),
        "LANDO_USER_CACHE_ROOT": str(root / "cache"),
        "LANDO_SYSTEM_PLUGIN_ROOT": str(root / "system"),
        "LANDO_CONFIG__TELEMETRY__ENABLED": "0",
    }


def probes(command_id: str, spec: dict) -> list[tuple[str, list[str]]]:
    rows = [
        (f"{command_id}/help", [command_id, "--help"]),
        (f"{command_id}/unknown", [command_id, "--not-a-lando-flag"]),
        (f"{command_id}/json", [command_id, "--not-a-lando-flag", "--format=json"]),
    ]
    if any(arg.get("required") for arg in spec.get("args") or []):
        rows.append((f"{command_id}/missing-arg", [command_id]))
    for flag in spec.get("flags") or []:
        name = flag["name"]
        if flag.get("kind") == "option" and flag.get("options"):
            rows.append((f"{command_id}/bad-option", [command_id, f"--{name}=not-a-valid-option"]))
            return rows
    for flag in spec.get("flags") or []:
        if flag.get("kind") == "option" and flag.get("value_type") == "integer":
            rows.append((f"{command_id}/bad-int", [command_id, f"--{flag['name']}=x"]))
            return rows
    for flag in spec.get("flags") or []:
        if flag.get("kind") == "option":
            rows.append((f"{command_id}/missing-value", [command_id, f"--{flag['name']}"]))
            break
    return rows


def catalog_probes() -> list[tuple[str, list[str]]]:
    rows: list[tuple[str, list[str]]] = []
    for command_id, spec in (CATALOG.get("commandsMeta") or {}).items():
        rows.extend(probes(command_id, spec))
    return rows


TEMP_ROOT = re.compile(r"/tmp/opencode/tmp[A-Za-z0-9_]+")


def stamp(text: str) -> str:
    return VERSION.sub("VERSION", TEMP_ROOT.sub("<tmp>", text))


def fixture_report(text: str, root: Path) -> str:
    """Normalize only the root prefix of verified report directory fields."""
    def directory(match: re.Match[str]) -> str:
        field, value = match.group("field", "path")
        path = Path(value)
        if not path.is_relative_to(root) or not path.resolve().is_relative_to(root):
            raise FixturePathError(f"{field} is outside {root}: {value}")
        return f"{field}: <ROOT>{value[len(str(root)):]}"

    return REPORT_DIR.sub(directory, text)


def invoke(binary: Path, argv: list[str], env: dict[str, str], cwd: Path) -> dict[str, str | int]:
    done = subprocess.run(
        [str(binary), *argv], cwd=cwd, env=env, capture_output=True, timeout=8, stdin=subprocess.DEVNULL,
    )
    return {
        "code": done.returncode,
        "out": fixture_report(stamp(done.stdout.decode("utf-8", "replace")), cwd.parent),
        "err": fixture_report(stamp(done.stderr.decode("utf-8", "replace")), cwd.parent),
    }


def refused(command_id: str, row: dict[str, str | int]) -> bool:
    if int(row["code"]) == 0:
        return False
    text = f"{row['out']}{row['err']}"
    if command_id in ("meta:bun", "meta:x"):
        return int(row["code"]) == 2 and command_id in text and "NativeBunUnavailableError" in text
    return "NotImplementedError" in text and command_id in text


def collect(binary: Path) -> dict[str, dict[str, str | int | list[str]]]:
    rows = catalog_probes()
    with tempfile.TemporaryDirectory(dir="/tmp/opencode") as scratch:
        root = Path(scratch)
        env = environment(root)
        cwd = root / "app"
        cwd.mkdir()
        with ThreadPoolExecutor(8) as pool:
            found = list(pool.map(lambda item: (item[0], invoke(binary, item[1], env, cwd), item[1]), rows))
    return {name: {**row, "argv": argv} for name, row, argv in found}


def generate(binary: str) -> int:
    cases = collect(Path(binary).resolve())
    STORE.write_text(json.dumps(cases, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"{len(cases)} probes")
    return 0


def check(binary: str) -> int:
    answers = json.loads(STORE.read_text(encoding="utf-8"))
    for answer in answers.values():
        # Older captures stored the real fixture root rather than its placeholder.
        answer["err"] = STORED_REPORT_ROOT.sub(
            "logsDir: <ROOT>/cache/logs\ncacheDir: <ROOT>/cache", answer["err"],
        )
    found = collect(Path(binary).resolve())
    implemented: set[str] = set()
    refused_names: set[str] = set()
    wrong: list[str] = []
    fixed: list[str] = []
    commands = {name.split("/", 1)[0] for name in answers}
    for command_id in sorted(commands):
        keys = [name for name in answers if name.startswith(command_id + "/")]
        equal = all(found[name]["code"] == answers[name]["code"]
                    and stamp(found[name]["out"]) == stamp(answers[name]["out"])
                    and stamp(found[name]["err"]) == stamp(answers[name]["err"]) for name in keys)
        if equal:
            implemented.add(command_id)
            continue
        if all(refused(command_id, found[name]) or (
            found[name]["code"] == answers[name]["code"]
            and stamp(found[name]["out"]) == stamp(answers[name]["out"])
            and stamp(found[name]["err"]) == stamp(answers[name]["err"])
        ) for name in keys) and any(refused(command_id, found[name]) for name in keys):
            refused_names.add(command_id)
            continue
        wrong.append(command_id)
        for name in keys:
            got, want = found[name], answers[name]
            if got["code"] == want["code"] and stamp(got["out"]) == stamp(want["out"]) and stamp(got["err"]) == stamp(want["err"]):
                continue
            print(f"WRONG {name} {got['argv']}\n  native {got['code']} {got['out'][:160]!r} {got['err'][:160]!r}\n  answer {want['code']} {want['out'][:160]!r} {want['err'][:160]!r}")
    listed = {name.split("/", 1)[0] for name in KNOWN}
    for command_id in sorted(listed - refused_names - set(wrong)):
        if command_id in implemented:
            fixed.append(command_id)
    for command_id in sorted(refused_names - listed):
        print(f"UNLISTED refuse {command_id}")
        wrong.append(command_id)
    for command_id in fixed:
        print(f"FIXED {command_id}: remove it from cli-known.txt")
    print(f"CLI catalog: {len(implemented)} implemented, {len(refused_names)} refused, {len(set(wrong) | set(fixed))} wrong")
    return 1 if wrong or fixed or refused_names != listed else 0


if __name__ == "__main__":
    action = {"check": check, "generate": generate}.get(sys.argv[1]) if len(sys.argv) == 3 else None
    raise SystemExit(__doc__ if action is None else action(sys.argv[2]))
