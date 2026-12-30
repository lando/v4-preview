#!/usr/bin/env python3
"""Reference plans for the Landofile corpus in corpus.json.

  plans.py check BIN    load and plan each case with the planner CLI BIN and compare the plans
  plans.py generate     rewrite plans.json.xz from this checkout (needs `bun run bootstrap`)

A plan holds its app's path and keys made from it, so the reference plans every app below ROOT
and the check plans for the same path. A case in plans-known.txt may be refused by name, never planned
differently. A listed case that matches fails the check, so the list only shrinks.
"""
import json
import lzma
import os
import platform
import pwd
import shutil
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import corpus

STORE = corpus.HERE / "plans.json.xz"
KNOWN = set((corpus.HERE / "plans-known.txt").read_text().split())
ROOT = Path("/tmp/lando-plan-corpus")
HOME = ROOT / "home"
sys.path.insert(0, str(corpus.HERE.parents[1] / "planner" / "oracle"))
import compare  # noqa: E402


REFUSED = "refused:"


def app_path(name):
    return ROOT / name.replace("/", "-")


def reference(item):
    name, case = item
    app = app_path(name)
    corpus.write_files(app, case["files"])
    answer = app.with_suffix(".json")
    # Bun can repeat part of a long write to a pipe.
    with answer.open("w") as out:
        subprocess.run(["bun", str(corpus.HERE / "plan.ts"), str(app)], cwd=corpus.REPO, stdout=out,
                       env={"HOME": str(HOME), "PATH": os.environ["PATH"], "LANDO_TELEMETRY": "0"} | case.get("env", {}))
    found = json.loads(answer.read_text(encoding="utf-8"))
    return name, {"plan": found["plan"]} if found["ok"] else {"error": found["error"]["_tag"]}


def generate():
    cases = json.loads(corpus.STORE.read_text(encoding="utf-8"))
    shutil.rmtree(ROOT, ignore_errors=True)
    with ThreadPoolExecutor(6) as pool:
        plans = dict(pool.map(reference, cases.items()))
    shutil.rmtree(ROOT)
    user = pwd.getpwuid(os.getuid())
    host = {"os": platform.system().lower(), "arch": {"x86_64": "x64", "aarch64": "arm64"}[platform.machine()],
            "user": user.pw_name, "uid": str(user.pw_uid), "gid": str(user.pw_gid), "home": user.pw_dir}
    text = json.dumps({"host": host, "cases": plans}, ensure_ascii=False, separators=(",", ":"))
    STORE.write_bytes(lzma.compress(text.encode(), preset=9))
    print(f"{len(plans)} cases, {sum('plan' in plan for plan in plans.values())} plans")


def difference(name, case, expected, host, scratch):
    app, root = scratch / app_path(name).name, app_path(name)
    corpus.write_files(app, case["files"])
    answer = json.loads(case["answer"].replace(corpus.ROOT, str(app)))
    document = {} if "_tag" in answer else answer
    payload = compare.corpus_input(name, document, app) | {
        "document": None, "host": host | {"env_home": str(HOME)}, "appRoot": str(root), "loadRoot": str(app),
        "dataRoot": str(HOME / ".local/share/lando"), "source": str(root / ".lando.yml"),
    }
    code, out, err = compare.run_planner(payload, {"HOME": str(HOME), "PATH": os.environ["PATH"]} | case.get("env", {}))
    if "error" in expected:
        return None if code else f"planned, but the reference reports {expected['error']}"
    if code:
        return f"{REFUSED} {err[:300]}"
    paths = []
    compare.diff_paths(compare.normalize(expected["plan"]), compare.normalize(json.loads(out.replace(str(app), str(root)))), paths)
    return f"{len(paths)} paths differ: {'; '.join(paths[:6])}" if paths else None


def check(binary):
    compare.BINARY = Path(binary).resolve()
    stored = json.loads(lzma.decompress(STORE.read_bytes()))
    cases = json.loads(corpus.STORE.read_text(encoding="utf-8"))
    names = stored["cases"].keys() & cases.keys()
    if names != stored["cases"].keys():
        sys.exit(f"plans.json.xz holds cases corpus.json lacks: {sorted(stored['cases'].keys() - names)}")
    with tempfile.TemporaryDirectory() as scratch, ThreadPoolExecutor(6) as pool:
        found = pool.map(lambda name: difference(name, cases[name], stored["cases"][name], stored["host"], Path(scratch)), sorted(names))
        failed = {name: text for name, text in zip(sorted(names), found) if text}
    gaps = {name for name, text in failed.items() if name in KNOWN and text.startswith(REFUSED)}
    for name in sorted(failed.keys() - gaps):
        print(f"DIFF {name}\n  {failed[name]}")
    for name in sorted(KNOWN - failed.keys()):
        print(f"FIXED {name}: remove it from plans-known.txt")
    plans = sum("plan" in case for case in stored["cases"].values())
    print(f"Plan corpus: {len(names) - len(failed)}/{len(names)} equal ({plans} plans, {len(names) - plans} refusals), {len(gaps)} known")
    return 1 if gaps != KNOWN or gaps != failed.keys() else 0


if __name__ == "__main__":
    if sys.argv[1:] == ["generate"]:
        sys.exit(generate())
    if len(sys.argv) == 3 and sys.argv[1] == "check":
        sys.exit(check(sys.argv[2]))
    sys.exit(__doc__)
