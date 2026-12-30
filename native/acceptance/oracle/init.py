#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
# Run: python3 -B init.py generate /absolute/path/to/reference/lando
#      python3 -B init.py check /absolute/path/to/native/lando
"""Compare the compiled init surfaces, including the complete project tree."""
from __future__ import annotations

import base64
import concurrent.futures
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
from typing import Final, TypedDict
from uuid import UUID

HERE: Final = Path(__file__).resolve().parent
ANSWERS: Final = HERE / "init.json"
KNOWN: Final = HERE / "init-known.txt"
CATALOG: Final = HERE.parents[1] / "recipe_catalog.json"


class Case(TypedDict):
    recipe: str
    name: str
    argv: list[str]
    seed: str


class Entry(TypedDict):
    path: str
    mode: int
    content: str | None


class Answer(TypedDict):
    argv: list[str]
    code: int
    stdout: str
    stderr: str
    files: list[Entry]


class Run(TypedDict):
    answer: Answer
    receipt: str | None


# Recipes with no declared options still exercise distinct names, and reject
# passing a recipe option rather than silently dropping it.
OPTIONS: Final[dict[str, tuple[str, str]]] = {
    "astro": ("node=22 database=mariadb", "node=26 database=postgres"),
    "backdrop": ("php=8.3 composer=false", "database=mysql:8.4 webroot=docroot"),
    "bedrock": ("php=8.3 cron=true", "php=8.4 redis=true"),
    "craft": ("php=8.3 composer=2.7.7", "database=mysql:8.4 webroot=htdocs"),
    "django": ("database=sqlite celery=true", "celery=true"),
    "drupal": ("drupal=11 php=8.3 webserver=nginx", "drupal=12 php=8.5 cron=true"),
    "drupal-cms": ("php=8.3 webserver=nginx", "php=8.4 cron=true"),
    "drupal-contrib": ("project=test_theme type=theme", "project=test_profile type=profile webserver=nginx"),
    "joomla": ("php=8.3 composer=false", "database=mysql:8.4 webroot=htdocs"),
    "lamp": ("php=8.3 composer=false", "database=mysql:8.4 webroot=htdocs"),
    "laravel": ("php=8.3 database=sqlite worker=true", "webroot=htdocs redis=true scheduler=true"),
    "lemp": ("php=8.3", "php=8.4"),
    "mean": ("node=22 redis=true", "node=26 redis=true"),
    "nextjs": ("node=22 database=none auth=clerk", "node=26 database=mariadb auth=nextauth"),
    "node-api": ("node=22 framework=hono database=none", "node=26 framework=fastify"),
    "rails": ("database=sqlite", "database=sqlite"),
    "sveltekit": ("node=22 adapter=auto database=postgres", "node=26 database=mariadb"),
    "symfony": ("php=8.3 database=mysql:8.4 redis=true", "php=8.4 webroot=htdocs composer=2.7.7"),
    "wordpress": ("php=8.3 cron=true", "php=8.4 redis=true"),
    "wordpress-plugin": ("slug=theme-lab type=theme", "slug=plugin-lab php=8.3 webserver=nginx"),
}


def cases() -> list[Case]:
    rows: list[Case] = []
    for row in json.loads(CATALOG.read_text(encoding="utf-8")):
        recipe = row["id"]
        first, second = OPTIONS.get(recipe, ("", ""))
        invalid_option = row["prompts"][0]["name"] if row["prompts"] else "unknown-option"
        for scenario, name, options in (
            ("default", "shop", ""),
            ("custom-a", "shop-canary", first),
            ("custom-b", "shop-preview", second),
            ("invalid", "shop", f"{invalid_option}=%not-valid%"),
        ):
            args = ["init", "project", f"--recipe={recipe}", f"--name={name}", "--yes"]
            args.extend(f"--answer={answer}" for answer in options.split())
            for fmt in ("json", "text"):
                rows.append({"recipe": recipe, "name": f"{recipe}/{scenario}/{fmt}",
                             "argv": [*args, f"--format={fmt}"], "seed": ""})
    for scenario, seed in (("nonempty", "keep.txt"), ("scaffold-present", "hugo.toml"),
                           ("landofile-present", ".lando.yml")):
        for fmt in ("json", "text"):
            rows.append({"recipe": "hugo", "name": f"hugo/{scenario}/{fmt}", "seed": seed,
                         "argv": ["init", ".", "--recipe=hugo", "--name=shop", "--yes", f"--format={fmt}"]})
    return rows


def snapshot(root: Path) -> list[Entry]:
    found: list[Entry] = []
    if root.is_dir():
        for path in [root, *sorted(root.rglob("*"))]:
            info = path.lstat()
            assert stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode), path
            content = base64.b64encode(path.read_bytes()).decode("ascii") if stat.S_ISREG(info.st_mode) else None
            found.append({"path": path.relative_to(root).as_posix(),
                          "mode": stat.S_IMODE(info.st_mode), "content": content})
    return found


def invoke(binary: Path, case: Case, scratch: Path) -> Run:
    with tempfile.TemporaryDirectory(dir=scratch) as folder:
        root = Path(folder)
        cwd = root / "work"
        home = root / "home"
        cwd.mkdir()
        home.mkdir()
        project = cwd / "project"
        working_directory = cwd
        if case["seed"]:
            project.mkdir()
            (project / case["seed"]).write_bytes(b"preserve existing bytes\n")
            working_directory = project
        env = {
            "HOME": str(home), "PATH": "/usr/bin:/bin", "TMPDIR": str(root),
            "LANG": "C.UTF-8", "NO_COLOR": "1", "LANDO_PROVIDER": "disabled",
            "LANDO_CONFIG__TELEMETRY__ENABLED": "false",
        }
        proc = subprocess.run([binary, *case["argv"]], cwd=working_directory, env=env, stdin=subprocess.DEVNULL,
                              capture_output=True, timeout=25)
        stdout, stderr = proc.stdout.decode(), proc.stderr.decode()
        receipt_id = None
        if proc.returncode == 0 and case["name"].endswith("/json"):
            receipt_id = json.loads(stdout)["result"]["receipt"]["id"]
            assert UUID(receipt_id).version == 4 and str(UUID(receipt_id)) == receipt_id, case["name"]
            assert stdout.count(receipt_id) == 1, case["name"]
            stdout = stdout.replace(receipt_id, "<UUIDv4>", 1)
        if proc.returncode == 0 and case["name"].endswith("/text"):
            # Progress timestamps measure this invocation, not a recipe result.
            stderr = re.sub(r"(?m)^((?:\[render\] ✓ complete|▶ Initialized)[^\n]*) "
                            r"\((?:\d+ms|\d+(?:\.\d+)?s)\)$", r"\1 (<elapsed>)", stderr)
        return {"receipt": receipt_id, "answer": {
            "argv": case["argv"], "code": proc.returncode,
            "stdout": stdout.replace(str(cwd), "<CWD>").replace(str(home), "<HOME>"),
            "stderr": stderr.replace(str(cwd), "<CWD>").replace(str(home), "<HOME>"),
            "files": snapshot(cwd / "project"),
        }}


def collect(binary: Path) -> dict[str, Answer]:
    os.umask(0o022)
    rows = cases()
    with tempfile.TemporaryDirectory(dir="/tmp/opencode", prefix="init-oracle-") as directory:
        scratch = Path(directory)
        with concurrent.futures.ThreadPoolExecutor(6) as pool:
            found = list(pool.map(lambda row: invoke(binary, row, scratch), rows))
    receipts = [run["receipt"] for run in found if run["receipt"] is not None]
    assert len(receipts) == len(set(receipts)), "Initialization reused a receipt UUID"
    return {row["name"]: run["answer"] for row, run in zip(rows, found, strict=True)}


def check(binary: Path) -> int:
    wanted = json.loads(ANSWERS.read_text(encoding="utf-8"))
    known = {line.strip() for line in KNOWN.read_text(encoding="utf-8").splitlines() if line.strip()}
    found = collect(binary)
    assert wanted.keys() == found.keys(), "Recipe inventory changed; recapture from the reference"
    refused: set[str] = set()
    wrong: set[str] = set()
    matching: set[str] = set()
    for key, actual in found.items():
        recipe = key.split("/", 1)[0]
        if actual == wanted[key]:
            matching.add(key)
            continue
        output = actual["stdout"] + actual["stderr"]
        if key in known and actual["code"] != 0 and not actual["files"] and (
            "NotImplementedError" in output and recipe in output
        ):
            refused.add(key)
            continue
        wrong.add(key)
        changed = [field for field in actual if actual[field] != wanted[key][field]]
        print(f"WRONG {key}: {', '.join(changed)} (native {actual['code']}, reference {wanted[key]['code']})")
    fixed = known & matching
    for key in sorted(fixed):
        print(f"FIXED {key}: remove it from init-known.txt")
    fully_equal = {row["recipe"] for row in cases()
                   if all(key in matching for key in found if key.startswith(row["recipe"] + "/"))}
    recipe_count = len({case["recipe"] for case in cases()})
    print(f"Init: {len(fully_equal)}/{recipe_count} recipes equal; "
          f"{len(matching)}/{len(found)} cases equal, {len(refused)} refused, {len(wrong)} wrong")
    return int(bool(wrong or fixed or refused != known))


if __name__ == "__main__":
    if len(sys.argv) != 3 or sys.argv[1] not in {"check", "generate"}:
        raise SystemExit(__doc__)
    executable = Path(sys.argv[2]).resolve(strict=True)
    if sys.argv[1] == "generate":
        answers = collect(executable)
        ANSWERS.write_text(json.dumps(answers, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
        print(f"Captured {len(answers)} reference cases")
    else:
        raise SystemExit(check(executable))
