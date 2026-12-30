#!/usr/bin/env python3
"""Compare native load to the loader-only reference probe for extra cases."""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
REPO = ROOT.parent
BIN = ROOT / "dist" / "landofile"
PROBE = ROOT / "acceptance" / "oracle" / "load.ts"
CASES = ROOT / "acceptance" / "oracle" / "cases"

# (name, extra env)
CASE_ENV = {
    "env-set": {"MY_VAR": "set"},
    "env-absent": {},
}


def reference(app: Path, extra_env: dict[str, str]) -> dict:
    env = os.environ.copy()
    env.update(extra_env)
    out = subprocess.run(
        ["bun", str(PROBE), str(app)],
        cwd=str(REPO),
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    if not out.stdout.strip():
        raise SystemExit(f"reference produced no stdout for {app.name}: {out.stderr}")
    return json.loads(out.stdout)


def native(app: Path, extra_env: dict[str, str]) -> dict:
    env = os.environ.copy()
    env.update(extra_env)
    proc = subprocess.run(
        [str(BIN), "load", str(app)],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode == 0:
        return {"ok": True, "document": json.loads(proc.stdout)}
    err = proc.stderr.strip() or proc.stdout.strip()
    try:
        payload = json.loads(err)
    except json.JSONDecodeError:
        payload = {"message": err}
    return {"ok": False, "error": payload}


def same(ref: dict, nat: dict) -> bool:
    if ref.get("ok") and nat.get("ok"):
        return ref["document"] == nat["document"]
    if not ref.get("ok") and not nat.get("ok"):
        r, n = ref.get("error") or {}, nat.get("error") or {}
        rtag = r.get("_tag") or r.get("tag")
        ntag = n.get("_tag") or n.get("tag")
        return rtag == ntag
    return False


def main() -> int:
    names = sorted(p.name for p in CASES.iterdir() if p.is_dir()) if CASES.exists() else []
    failed = 0
    for name in names:
        extra = CASE_ENV.get(name, {})
        app = CASES / name
        ref = reference(app, extra)
        nat = native(app, extra)
        if same(ref, nat):
            print(f"ok  {name}")
        else:
            failed += 1
            print(f"DIFF {name}")
            print(f"  ref ok={ref.get('ok')} {json.dumps(ref, separators=(',', ':'))[:400]}")
            print(f"  nat ok={nat.get('ok')} {json.dumps(nat, separators=(',', ':'))[:400]}")
    print(f"{len(names) - failed}/{len(names)} extra cases equal to reference")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
