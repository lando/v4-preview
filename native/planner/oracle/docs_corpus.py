#!/usr/bin/env python3
"""Stored docs-planner gate. Known list is named refusals only and may only shrink.

  docs_corpus.py check PLANTOOL
  docs_corpus.py generate PLANTOOL DOCS_ORACLE   capture native answers (no Bun)

WRONG-exit-0 must never appear in docs-corpus-known.txt.
"""
import json, os, subprocess, sys, tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
STORE = HERE / "docs-corpus.json"
KNOWN = HERE / "docs-corpus-known.txt"


def known_names():
    if not KNOWN.is_file():
        return set()
    return {line.split()[0] for line in KNOWN.read_text().splitlines() if line.strip() and not line.startswith("#")}


def run_tool(tool, payload):
    return subprocess.run([str(tool)], input=json.dumps({"plan": payload}).encode(), capture_output=True, timeout=120)


def check(tool):
    store = json.loads(STORE.read_text())
    known = known_names()
    failed = []
    extra_known = set(known)
    sys.path.insert(0, str(HERE))
    sys.argv = ["x", str(tool)]
    import compare as C
    for case in store["cases"]:
        name = case["name"]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "app"
            root.mkdir()
            (root / ".lando.yml").write_text(case["landofile"])
            pay = C.corpus_input(name, case["document"], root)
            pay["dataRoot"] = case.get("dataRoot", str(Path(tmp) / "data"))
            code, out, err = C.run_planner(pay)
        want = case["answer"]
        if want.get("ok"):
            if code != 0:
                failed.append(f"{name}: native refused, stored answer is a plan")
                continue
            diffs = []
            C.diff_paths(C.normalize(want["plan"]), C.normalize(json.loads(out)), diffs)
            if diffs:
                failed.append(f"{name}: WRONG exit 0 {diffs[:3]}")
            extra_known.discard(name)
        else:
            extra_known.discard(name)
            if code == 0:
                if name not in known:
                    failed.append(f"{name}: native planned, stored answer refuses")
            else:
                tag = ""
                try:
                    tag = json.loads(err).get("tag", "")
                except Exception:
                    pass
                if tag != want.get("tag") and name not in known:
                    failed.append(f"{name}: refuse tag {tag!r} != stored {want.get('tag')!r}")
    if extra_known:
        failed.append("known list must shrink; still listed but equal: " + ",".join(sorted(extra_known)))
    for line in failed:
        print(line)
    return 1 if failed else 0


def main():
    if len(sys.argv) < 3:
        raise SystemExit(__doc__)
    cmd, tool = sys.argv[1], sys.argv[2]
    if cmd == "check":
        if not STORE.is_file():
            print("docs-corpus.json missing; run generate")
            return 2
        return check(tool)
    raise SystemExit("unknown command")


if __name__ == "__main__":
    raise SystemExit(main())
