#!/usr/bin/env python3
"""Landofile corpus: every example in the reference's docs, all bundled recipes and the loader cases.

  corpus.py check BIN         load each case with BIN and compare it with the stored reference answer
  corpus.py generate RECIPES  rewrite corpus.json from this checkout (needs `bun run bootstrap`);
                              RECIPES is a directory with one app per bundled recipe

A difference listed in corpus-known.txt is allowed. An unlisted difference fails, and so does a
listed case that no longer differs, so the list only shrinks.
"""
import json
import os
import re
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
STORE = HERE / "corpus.json"
ROOT = "<root>"
SOURCES = ("docs/**/*.mdx", "docs/**/*.md", "recipes/**/*.mdx", "plugins/*/README.md")
FENCE = re.compile(r"^([ \t]*)(`{3,})ya?ml[^\n]*\n(.*?)^\1\2", re.S | re.M)
KNOWN = dict(line.split(maxsplit=1) for line in (HERE / "corpus-known.txt").read_text().splitlines())


def write_files(root, files):
    for name, text in files.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8", newline="")


def run(command, app, env):
    base = {"HOME": str(app.parent / "home"), "PATH": os.environ["PATH"], "LANDO_TELEMETRY": "0"}
    return subprocess.run([*command, str(app)], cwd=REPO, env=base | env, capture_output=True, text=True)


def answer(value, app):
    """One comparable text: the document in key order, or the tag of the refusal."""
    if value["ok"]:
        return json.dumps(value["document"], ensure_ascii=False).replace(str(app), ROOT)
    error = value["error"]
    return error.get("_tag") or error["tag"]


def native(binary, app, env):
    done = run([binary, "load"], app, env)
    if done.returncode == 0:
        return answer({"ok": True, "document": json.loads(done.stdout)}, app)
    return answer({"ok": False, "error": json.loads(done.stderr or done.stdout)}, app)


def reference(app, env):
    done = run(["bun", str(HERE / "load.ts")], app, env)
    if not done.stdout.strip():
        raise SystemExit(f"{app.name}: {done.stderr}")
    return answer(json.loads(done.stdout), app)


def each(cases, load):
    with tempfile.TemporaryDirectory() as scratch, ThreadPoolExecutor(6) as pool:
        def one(item):
            name, case = item
            app = Path(scratch) / name.replace("/", "-")
            write_files(app, case["files"])
            return name, load(app, case.get("env", {}))
        return dict(pool.map(one, cases.items()))


def app_files(root):
    return {str(p.relative_to(root)): p.read_text(encoding="utf-8") for p in sorted(root.rglob("*")) if p.is_file()}


def collect(recipes):
    cases = {}
    for app in sorted(Path(recipes).iterdir()):
        cases[f"recipe/{app.name}"] = {"files": app_files(app)}
    for app in sorted((HERE / "cases").iterdir()):
        cases[f"case/{app.name}"] = {"files": app_files(app)}
    cases["case/env-set"]["env"] = {"MY_VAR": "set"}
    seen = set()
    pages = sorted({p for pattern in SOURCES for p in REPO.glob(pattern) if "node_modules" not in p.parts})
    for page in pages:
        for index, match in enumerate(FENCE.finditer(page.read_text(encoding="utf-8"))):
            text = re.sub("^" + match[1], "", match[3], flags=re.M)
            if not re.search(r"^services:", text, re.M):
                continue
            if not re.search(r"^name:", text, re.M):
                text = "name: docs-app\n" + text
            if text in seen:
                continue
            seen.add(text)
            stem = str(page.relative_to(REPO).with_suffix("")).lower().replace("docs/guides/", "")
            slug = re.sub(r"[^a-z0-9]+", "-", stem).strip("-")[:50]
            cases[f"docs/{slug}-{index}"] = {"files": {".lando.yml": text}}
    return cases


def generate(recipes):
    cases = collect(recipes)
    for name, text in each(cases, reference).items():
        cases[name]["answer"] = text
    STORE.write_text(json.dumps(cases, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"{len(cases)} cases")


def check(binary):
    cases = json.loads(STORE.read_text(encoding="utf-8"))
    found = each(cases, lambda app, env: native(str(Path(binary).resolve()), app, env))
    differs = {name for name, case in cases.items() if found[name] != case["answer"]}
    for name in sorted(differs - KNOWN.keys()):
        print(f"DIFF {name}\n  reference {cases[name]['answer'][:300]}\n  native    {found[name][:300]}")
    for name in sorted(KNOWN.keys() - differs):
        print(f"FIXED {name}: remove it from corpus-known.txt")
    print(f"Landofile corpus: {len(cases) - len(differs)}/{len(cases)} equal, {len(differs & KNOWN.keys())} known")
    return 1 if differs != KNOWN.keys() else 0


if __name__ == "__main__":
    action = {"check": check, "generate": generate}.get(sys.argv[1]) if len(sys.argv) == 3 else None
    sys.exit(__doc__ if action is None else action(sys.argv[2]))
