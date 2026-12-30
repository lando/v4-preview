#!/usr/bin/env python3
"""Seeded splice apps from accepted docs Landofiles.

  splice.py SEED COUNT OUT [only]   OUT is wiped. `only` keeps apps listed in equal.txt
                                    next to this script, else every accepted docs oracle.

Needs a docs oracle tree at $LANDO_DOCS_CORPUS or /tmp/opencode/docscorpus (apps/ + o/).
Reference planning is a separate step: splice_oracle.sh OUT
"""
import json, os, random, shutil, sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
seed, count, out = int(sys.argv[1]), int(sys.argv[2]), Path(sys.argv[3])
only = set()
if len(sys.argv) > 4:
    equal = HERE / "equal.txt"
    only = set(equal.read_text().split()) if equal.is_file() else set()
try:
    import yaml
except ImportError:
    raise SystemExit("splice.py needs PyYAML")

class Dm(yaml.SafeDumper):
    def increase_indent(self, flow=False, indentless=False):
        return super().increase_indent(flow, False)
    def ignore_aliases(self, data):
        return True

docs = Path(os.environ.get("LANDO_DOCS_CORPUS", "/tmp/opencode/docscorpus"))
rng = random.Random(seed)
pool = []
for f in sorted((docs / "o").glob("*.json")):
    if only and f.stem not in only:
        continue
    try:
        d = json.loads(f.read_text())
    except Exception:
        continue
    if not d.get("ok"):
        continue
    try:
        y = yaml.safe_load((docs / "apps" / f.stem / ".lando.yml").read_text())
    except Exception:
        continue
    if not isinstance(y, dict) or not isinstance(y.get("services"), dict):
        continue
    extra = [p for p in (docs / "apps" / f.stem).iterdir() if p.name != ".lando.yml"]
    for n, s in y["services"].items():
        if isinstance(s, dict) and "type" in s:
            pool.append((f.stem, n, s, extra, y))
by = {}
for p in pool:
    by.setdefault(str(p[2]["type"]).split(":")[0], []).append(p)
shutil.rmtree(out, ignore_errors=True)
for i in range(count):
    n = f"x{seed}n{i}"
    root = out / "apps" / n
    root.mkdir(parents=True)
    svcs, src, doc = {}, [], {"name": n}
    for _ in range(rng.choice([1, 2, 2, 3])):
        fam = rng.choice(sorted(by))
        a = rng.choice(by[fam])
        s = json.loads(json.dumps(a[2], default=str))
        src.append(a[0])
        for _ in range(rng.choice([0, 1, 1, 2])):
            b = rng.choice(by[fam])
            ks = [k for k in b[2] if k not in ("type", "dependsOn")]
            if ks:
                k = rng.choice(ks)
                s[k] = json.loads(json.dumps(b[2][k], default=str))
                src.append(b[0] + "." + k)
        if rng.random() < 0.35:
            g = rng.choice(pool)
            ks = [k for k in g[2] if k in (
                "environment", "ports", "labels", "mounts", "storage", "hostnames",
                "routes", "user", "workingDirectory", "command", "healthcheck",
                "build", "logs", "security", "endpoints", "restart",
            )]
            if ks:
                k = rng.choice(ks)
                s[k] = json.loads(json.dumps(g[2][k], default=str))
                src.append(g[0] + "!" + k)
        name = a[1] if a[1] not in svcs else a[1] + str(len(svcs))
        svcs[name] = s
        for p in a[3]:
            t = root / p.name
            if not t.exists():
                (shutil.copytree if p.is_dir() else shutil.copy)(p, t)
    for s in svcs.values():
        if "dependsOn" in s:
            s["dependsOn"] = [x for x in svcs if svcs[x] is not s][:1] or None
        if s.get("dependsOn") is None:
            s.pop("dependsOn", None)
    if rng.random() < 0.3 and len(svcs) > 1:
        k = list(svcs)
        svcs[k[0]]["dependsOn"] = [k[1]]
    if rng.random() < 0.3:
        doc["tooling"] = {"go": {"service": list(svcs)[0], "cmd": rng.choice(["echo hi", ["echo a", "echo b"], "ls -la $PWD"])}}
    if rng.random() < 0.2:
        doc["primary"] = list(svcs)[-1]
    doc["services"] = svcs
    (root / ".lando.yml").write_text("# " + " ".join(src) + "\n" + yaml.dump(doc, Dumper=Dm, sort_keys=False, width=1000))
