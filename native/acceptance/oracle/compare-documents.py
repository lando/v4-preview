#!/usr/bin/env python3
"""Compare native landofile load JSON to oracle documents for all 28 recipes."""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
ORACLE = Path("/home/aaron/projects/core4-worktrees/bl-oracle/recipes")
APPS = ORACLE / "apps"
PLANS = ORACLE / "plans"
BIN = ROOT / "dist" / "landofile"


def main() -> int:
    ids = sorted(p.name for p in APPS.iterdir() if p.is_dir())
    matched = 0
    diffs: list[str] = []
    for rid in ids:
        raw = subprocess.check_output([str(BIN), "load", str(APPS / rid)], text=True).strip()
        want = json.dumps(json.loads((PLANS / f"{rid}.json").read_text())["document"], separators=(",", ":"))
        if raw == want:
            matched += 1
            print(f"ok  {rid}")
        else:
            diffs.append(rid)
            print(f"DIFF {rid}")
            got = json.loads(raw)
            expected = json.loads(want)
            gk, wk = list(got.keys()), list(expected.keys())
            if gk != wk:
                print(f"  keys {gk} != {wk}")
            gs, ws = json.dumps(got, indent=1), json.dumps(expected, indent=1)
            for a, b in zip(gs.splitlines(), ws.splitlines()):
                if a != b:
                    print(f"  got  {a}")
                    print(f"  want {b}")
                    break
    print(f"{matched}/{len(ids)} documents equal")
    return 0 if matched == len(ids) else 1


if __name__ == "__main__":
    sys.exit(main())
