#!/usr/bin/env python3
"""Compare native plan-tool to splice reference plans. No Bun at check time.

  splice_cmp.py PLANTOOL OUT
"""
import collections, json, re, sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
TOOL, CORPUS = sys.argv[1], Path(sys.argv[2])
sys.argv = ["x", TOOL]
sys.path.insert(0, str(HERE))
import compare as C

c = collections.Counter()
ex = collections.defaultdict(list)
why = collections.Counter()
wp = collections.Counter()
for f in sorted((CORPUS / "o").glob("*.json")):
    n = f.stem
    try:
        d = json.loads(f.read_text())
    except Exception:
        continue
    if not d.get("ok"):
        continue
    root = CORPUS / "apps" / n
    try:
        pay = C.corpus_input(n, d["document"], root)
        pay["dataRoot"] = str(CORPUS / "home/.local/share/lando")
        if d["plan"].get("identity", {}).get("repoGroupKey"):
            pay["repoGroupKey"] = d["plan"]["identity"]["repoGroupKey"]
        code, out, err = C.run_planner(pay)
    except Exception as e:
        c["harness error"] += 1
        ex["harness error"].append(n + " " + repr(e)[:100])
        continue
    if code:
        c["refuses by name"] += 1
        try:
            e = json.loads(err)
            why[(e.get("tag"), e.get("message", "")[:95])] += 1
        except Exception:
            why[err[:95]] += 1
        continue
    diffs = []
    C.diff_paths(C.normalize(d["plan"]), C.normalize(json.loads(out)), diffs)
    if diffs:
        c["WRONG exit 0"] += 1
        ex["WRONG exit 0"].append((n, len(diffs), diffs[:3]))
        for x in set(re.sub(r"\[\d+\]", "[]", re.sub(r"/services/[^/]+", "/services/*", str(y))) for y in diffs):
            wp[x[:110]] += 1
    else:
        c["equal"] += 1
print(dict(c))
print("## refusals")
for k, v in why.most_common(22):
    print(" ", v, k)
print("## wrong paths")
for k, v in wp.most_common(22):
    print(" ", v, k)
for k in ex:
    print("##", k)
    for e in ex[k][:25]:
        print(" ", str(e)[:260])
if c.get("WRONG exit 0"):
    raise SystemExit(1)
