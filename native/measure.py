#!/usr/bin/env python3
"""Compare trusted Linux builds on empty roots. Includes process launch and pipe I/O.
Every invocation has a fresh working directory. The OS page cache stays warm.
"""

import argparse
import gzip
import hashlib
import json
import math
import platform
import re
import statistics
import subprocess
import tempfile
import time
from pathlib import Path

from fixtures import environment


def payload(binary, files):
    entries = {}
    for path in files:
        if path.is_symlink():
            raise SystemExit(f"Cannot account for symlink: {path}")
        if path.is_dir():
            continue
        if not path.is_file():
            raise SystemExit(f"Expected regular file: {path}")
        data = path.read_bytes()
        entries[str(path.relative_to(binary.parent))] = {
            "bytes": len(data),
            "gzip9_bytes": len(gzip.compress(data, compresslevel=9, mtime=0)),
            "sha256": hashlib.sha256(data).hexdigest(),
        }
    dynamic = subprocess.check_output(["readelf", "-dW", binary], env={"LC_ALL": "C"}, text=True)
    return {
        "files": entries,
        "direct_dependencies": re.findall(r"\(NEEDED\).*?\[(.*?)\]", dynamic),
        **{k: sum(item[k] for item in entries.values()) for k in ("bytes", "gzip9_bytes")},
    }


def invoke(binary, flag, expected=None):
    with tempfile.TemporaryDirectory(prefix="lando-measure-", dir="/tmp") as root:
        env = environment(root)
        start = time.perf_counter_ns()
        proc = subprocess.run(
            [binary, flag], cwd=root, env=env, stdin=subprocess.DEVNULL,
            capture_output=True, timeout=25,
        )
        ms = (time.perf_counter_ns() - start) / 1e6
        if proc.returncode or proc.stderr or not proc.stdout:
            raise SystemExit(f"{binary} {flag}: exit {proc.returncode}, stderr {proc.stderr[:300]!r}")
        if expected is not None and proc.stdout != expected:
            raise SystemExit(f"{binary} {flag}: stdout differs from reference")
        return proc.stdout, ms


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", type=Path, required=True, help="trusted compiled Lando executable")
    parser.add_argument("--dist", type=Path, default=Path(__file__).resolve().parent / "dist")
    parser.add_argument("--samples", type=int, default=30)
    parser.add_argument("--case", choices=["version", "help"])
    args = parser.parse_args()
    if args.samples < 1:
        parser.error("--samples must be positive")
    baseline = args.baseline.resolve(strict=True)
    dist = args.dist.resolve(strict=True)
    native = dist / "lando"
    builds = {"baseline": baseline, "native": native}
    sizes = {"baseline": payload(baseline, [baseline]), "native": payload(native, sorted(dist.rglob("*")))}
    if sizes["baseline"]["files"][baseline.name]["sha256"] == sizes["native"]["files"]["lando"]["sha256"]:
        parser.error("identical binaries")

    expected = {}
    for case in ([args.case] if args.case else ["version", "help"]):
        flag = "--" + case
        expected[flag], _ = invoke(baseline, flag)
        invoke(native, flag, expected[flag])

    timings = {}
    for flag, stdout in expected.items():
        times = {key: [] for key in builds}
        for i in range(args.samples):
            for key in (reversed(builds) if i % 2 else builds):
                _, ms = invoke(builds[key], flag, stdout)
                times[key].append(ms)
        timings[flag] = {
            key: {"median": statistics.median(values), "p95": sorted(values)[math.ceil(0.95 * len(values)) - 1]}
            for key, values in times.items()
        }
    print(json.dumps({
        "platform": platform.platform(), "samples_per_case": args.samples,
        "payload": sizes, "fresh_process_ms": timings,
    }, indent=2))


if __name__ == "__main__":
    main()
