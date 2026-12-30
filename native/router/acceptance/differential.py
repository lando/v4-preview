#!/usr/bin/env python3
"""Differential proof: compare native route rendering with the reference TypeScript renderer."""
import argparse
import glob
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
NATIVE = HERE.parents[1]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--reference-root", default=os.environ.get("LANDO_REFERENCE_ROOT", str(Path.home() / "projects/core4-worktrees/ts-oracle-main")))
    parser.add_argument("--seed", type=int, default=20261230)
    parser.add_argument("--count", type=int, default=600)
    parser.add_argument("--oracle-plans", default=str(Path.home() / "projects/core4-worktrees/bl-oracle/recipes/plans"))
    parser.add_argument("--no-oracle", action="store_true")
    parser.add_argument("--work", default=None)
    args = parser.parse_args()
    work = Path(args.work or tempfile.mkdtemp(prefix="router-diff-"))
    work.mkdir(parents=True, exist_ok=True)
    blood = str(NATIVE / ".local/blood/blood")
    driver = work / "router-driver"
    subprocess.run([blood, "--frozen", "build", "router_driver.main", "--release", "-o", str(driver)], cwd=NATIVE, check=True)
    synthetic = work / "synthetic.json"
    subprocess.run([sys.executable, str(HERE / "generate.py"), "--seed", str(args.seed), "--count", str(args.count), "--out", str(synthetic)], check=True)
    cases = json.loads(synthetic.read_text())
    oracle_count = 0
    if not args.no_oracle and Path(args.oracle_plans).is_dir():
        for path in sorted(glob.glob(str(Path(args.oracle_plans) / "*.json"))):
            data = json.loads(Path(path).read_text())
            if data.get("ok") and isinstance(data.get("plan"), dict):
                cases.append({"key": "oracle-" + Path(path).stem, "plan": data["plan"]})
                oracle_count += 1
    all_cases = work / "cases.json"
    all_cases.write_text(json.dumps(cases, ensure_ascii=False))
    ref_out = work / "ref.json"
    subprocess.run(["bun", str(HERE / "reference.ts"), str(all_cases), str(ref_out), args.reference_root], check=True)
    expected = json.loads(ref_out.read_text())
    matched = 0
    bad = []
    for i, entry in enumerate(cases):
        case_path = work / f"case-{i}.json"
        case_path.write_text(json.dumps(entry, ensure_ascii=False))
        result = subprocess.run([str(driver), str(case_path)], capture_output=True)
        key = entry.get("key") or entry.get("id") or entry["plan"]["id"]
        if result.returncode == 0 and result.stdout.decode() == expected[key]:
            matched += 1
        else:
            bad.append((key, result.returncode, result.stdout.decode(errors="replace")[:200], result.stderr.decode(errors="replace")[:200]))
    print(f"equal {matched}/{len(cases)} (synthetic {len(cases) - oracle_count}, oracle plans {oracle_count}, seed {args.seed})")
    for item in bad[:10]:
        print("MISMATCH", item)
    return 0 if not bad else 1


if __name__ == "__main__":
    raise SystemExit(main())
