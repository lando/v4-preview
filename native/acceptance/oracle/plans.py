#!/usr/bin/env python3
"""Reference plans for the Landofile corpus in corpus.json.

  plans.py check BIN    load and plan each case with the planner CLI BIN and compare the plans
  plans.py generate     rewrite plans.json.xz from this checkout (needs `bun run bootstrap`)

Every case is planned once for each provider, with no engine running. A plan holds its app's path and
keys made from it, so the reference plans every app below ROOT and the check plans for the same path.
A case in plans-known.txt (`NAME PROVIDER` lines) may be refused by name, never planned differently.
A listed case that matches fails the check, so the list only shrinks.
"""
import itertools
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
import reference

STORE = corpus.HERE / "plans.json.xz"
KNOWN = {tuple(line.split()) for line in (corpus.HERE / "plans-known.txt").read_text().splitlines()}
PROVIDERS = ["lando", "docker", "podman"]
ROOT = Path("/tmp/lando-plan-corpus")
HOME = ROOT / "home"
sys.path.insert(0, str(corpus.HERE.parents[1] / "planner" / "oracle"))
import compare  # noqa: E402


REFUSED = "refused:"


def app_path(name):
    return ROOT / name.replace("/", "-")


def generate():
    cases = json.loads(corpus.STORE.read_text(encoding="utf-8"))
    shutil.rmtree(ROOT, ignore_errors=True)
    groups = {}
    for name, case in cases.items():
        corpus.write_files(app_path(name), case["files"])
        groups.setdefault(tuple(case.get("env", {}).items()), []).append(name)
    HOME.mkdir()
    plans = {provider: {} for provider in PROVIDERS}
    for provider, (env, names) in itertools.product(PROVIDERS, groups.items()):
        answers = ROOT / "answers"
        reference.plan([app_path(name) for name in names], answers, HOME, provider, env=dict(env))
        for name in names:
            found = json.loads((answers / f"{app_path(name).name}.json").read_text(encoding="utf-8"))
            plans[provider][name] = {"plan": found["plan"]} if found["ok"] else {"error": found["error"]["_tag"]}
    shutil.rmtree(ROOT)
    user = pwd.getpwuid(os.getuid())
    host = {"os": platform.system().lower(), "arch": {"x86_64": "x64", "aarch64": "arm64"}[platform.machine()],
            "user": user.pw_name, "uid": str(user.pw_uid), "gid": str(user.pw_gid), "home": user.pw_dir}
    text = json.dumps({"host": host, "providers": plans}, ensure_ascii=False, separators=(",", ":"))
    STORE.write_bytes(lzma.compress(text.encode(), preset=9))
    for provider, found in plans.items():
        print(f"{provider}: {len(found)} cases, {sum('plan' in plan for plan in found.values())} plans")


def difference(provider, name, case, expected, host, scratch):
    app, root = scratch / app_path(name).name, app_path(name)
    answer = json.loads(case["answer"].replace(corpus.ROOT, str(app)))
    document = {} if "_tag" in answer else answer
    payload = compare.corpus_input(name, document, app) | {
        "document": None, "host": host | {"env_home": str(HOME)}, "appRoot": str(root), "loadRoot": str(app),
        "dataRoot": str(HOME / ".local/share/lando"), "source": str(root / ".lando.yml"), "hostProvider": provider,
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
    failed = {}
    with tempfile.TemporaryDirectory() as scratch, ThreadPoolExecutor(6) as pool:
        for name, case in cases.items():
            corpus.write_files(Path(scratch) / app_path(name).name, case["files"])
        for provider, plans in stored["providers"].items():
            if plans.keys() != cases.keys():
                sys.exit(f"{provider} plans and corpus.json differ in {sorted(plans.keys() ^ cases.keys())}")
            found = list(pool.map(lambda name: difference(provider, name, cases[name], plans[name], stored["host"], Path(scratch)), plans))
            failed |= {(name, provider): text for name, text in zip(plans, found) if text}
            count = sum("plan" in plan for plan in plans.values())
            print(f"{provider} plans: {found.count(None)}/{len(plans)} equal ({count} plans, {len(plans) - count} refusals)")
    gaps = {case for case, text in failed.items() if case in KNOWN and text.startswith(REFUSED)}
    for case in sorted(failed.keys() - gaps):
        print(f"DIFF {' '.join(case)}\n  {failed[case]}")
    for case in sorted(KNOWN - failed.keys()):
        print(f"FIXED {' '.join(case)}: remove it from plans-known.txt")
    print(f"{len(gaps)} known")
    return 1 if gaps != KNOWN or gaps != failed.keys() else 0


if __name__ == "__main__":
    if sys.argv[1:] == ["generate"]:
        sys.exit(generate())
    if len(sys.argv) == 3 and sys.argv[1] == "check":
        sys.exit(check(sys.argv[2]))
    sys.exit(__doc__)
