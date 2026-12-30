#!/usr/bin/env python3
"""Compare reference and native installed bytes, download bytes, startup,
completion, config read, wall time and CLI peak RSS.

Installed bytes walk every regular file in a staged install (no symlinks or
special files). Download bytes compress each installed file separately with
gzip level 9 and zstd level 19 (multi-threaded) and sum the compressed sizes.
Wall time and peak RSS come from measure.c (fork/wait4).  Each workload uses a
fresh isolated HOME/Lando root fixture.  Cold startup evicts the target binary
from the OS page cache with posix_fadvise(POSIX_FADV_DONTNEED) before every
sample; the rest of the OS page cache remains in its normal state.  Warm
workloads run one warmup invocation before sampling.  Reference and candidate
alternate order by sample index.
"""

import argparse
import hashlib
import json
import math
import os
import platform
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
import zlib
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

from fixtures import environment  # noqa: E402

APP = """name: demo
services:
  web:
    type: node:22
  db:
    type: postgres
tooling:
  lint:
    service: web
    cmd: echo lint
"""

WORKLOADS = [
    ("startup-cold", ["--version"], "cold"),
    ("startup-warm", ["--version"], "warm"),
    ("completion", ["completion", "bash"], "warm"),
    ("config-read", ["app:config", "--format=json"], "warm"),
]


def sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def manifest(entry, root=None):
    if not entry.is_file() or not os.access(entry, os.X_OK):
        raise SystemExit(f"not an executable entry: {entry}")
    files = {}
    if root is None:
        files[entry.name] = {"bytes": entry.stat().st_size, "sha256": sha256(entry)}
    else:
        for path in sorted(root.rglob("*")):
            if path.is_symlink() or not (path.is_file() or path.is_dir()):
                raise SystemExit(f"stage must contain regular files only: {path}")
            if path.is_file():
                files[str(path.relative_to(root))] = {
                    "bytes": path.stat().st_size,
                    "sha256": sha256(path),
                }
        if entry.resolve() != entry or not entry.resolve().is_relative_to(root.resolve()):
            raise SystemExit(f"entry is outside its install root: {entry}")
    return {
        "root": str(root.resolve()) if root is not None else None,
        "entry": str(entry.resolve()),
        "files": files,
        "bytes": sum(item["bytes"] for item in files.values()),
    }


def gzip_size(path, level=9):
    compressor = zlib.compressobj(level, zlib.DEFLATED, 16 + zlib.MAX_WBITS)
    total = 0
    with open(path, "rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            total += len(compressor.compress(chunk))
    total += len(compressor.flush())
    return total


def zstd_size(path, level=19):
    zstd = shutil.which("zstd")
    if not zstd:
        return None
    proc = subprocess.Popen(
        [zstd, "-q", f"-{level}", "-T0", "-c", str(path)],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    total = 0
    count = 0
    while True:
        chunk = proc.stdout.read(1024 * 1024)
        if not chunk:
            break
        total += len(chunk)
        count += 1
    stderr = proc.stderr.read().decode("utf-8", "replace")
    if proc.wait() != 0:
        raise SystemExit(f"zstd failed on {path}: {stderr[:300]}")
    return total


def payload(install, entry):
    files = manifest(entry, install)
    gz = 0
    zstd = 0
    for rel, info in files["files"].items():
        path = (install / rel) if install is not None else entry.parent / rel
        gz += gzip_size(path)
        size = zstd_size(path)
        if size is None:
            zstd = None
        elif zstd is not None:
            zstd += size
    return {
        **files,
        "download_bytes": {
            "gzip-9": gz,
            "zstd-19": zstd,
        },
    }


def compile_measure(work):
    out = work / "measure"
    subprocess.run(["cc", "-O2", "-Wall", "-Werror", str(HERE / "measure.c"), "-o", str(out)], check=True)
    return out


def evict(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED)
    finally:
        os.close(fd)


def run_one(measure, binary, argv, workload, work, cold=False):
    root = Path(tempfile.mkdtemp(prefix=f"perf-{workload}-", dir=work))
    try:
        root = root.resolve()
        env = environment(root)
        app_dir = root / "app"
        app_dir.mkdir()
        if workload == "config-read":
            (app_dir / ".lando.yml").write_text(APP)
        stats = root / "stats"
        if cold:
            evict(binary)
        start = time.monotonic_ns()
        proc = subprocess.run(
            [str(measure), str(stats), str(binary), *argv],
            cwd=app_dir,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=120,
        )
        wall = (time.monotonic_ns() - start) / 1e6
        ns, kib = map(int, stats.read_text().split())
        return {
            "code": proc.returncode,
            "stdout": proc.stdout,
            "stderr": proc.stderr,
            "wall_ms": wall,
            "ns": ns,
            "kib": kib,
        }
    finally:
        shutil.rmtree(root, ignore_errors=True)


def percentiles(values):
    ordered = sorted(values)
    return {
        "min": ordered[0],
        "p50": ordered[math.ceil(50 * len(ordered) / 100) - 1],
        "p95": ordered[math.ceil(95 * len(ordered) / 100) - 1],
        "max": ordered[-1],
        "mean": round(statistics.fmean(ordered), 3),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--reference", required=True, type=Path, help="reference lando executable or install root")
    parser.add_argument("--candidate", required=True, type=Path, help="native staged install root or executable")
    parser.add_argument("--samples", type=int, default=20)
    parser.add_argument("--warmup", type=int, default=1)
    parser.add_argument("--out", type=Path)
    args = parser.parse_args()
    if args.samples < 1:
        parser.error("--samples must be positive")

    reference = args.reference.resolve()
    candidate = args.candidate.resolve()
    if reference.is_dir():
        ref_root, ref_entry = reference, reference / "lando"
    else:
        ref_root, ref_entry = None, reference
    if candidate.is_dir():
        cand_root, cand_entry = candidate, candidate / "lando"
    else:
        cand_root, cand_entry = None, candidate
    if ref_entry.samefile(cand_entry):
        raise SystemExit("reference and candidate must be different files")

    installs = {
        "reference": payload(ref_root, ref_entry),
        "candidate": payload(cand_root, cand_entry),
    }

    with tempfile.TemporaryDirectory(prefix="perf-measure-") as workdir:
        work = Path(workdir)
        measure = compile_measure(work)
        results = {}
        for workload, argv, mode in WORKLOADS:
            sides = {"reference": ref_entry, "candidate": cand_entry}
            warmup_output = {}
            for side, binary in sides.items():
                for _ in range(args.warmup):
                    row = run_one(measure, binary, argv, workload, work, cold=False)
                    if row["code"] != 0:
                        raise SystemExit(f"{side} {workload} warmup failed: {row['code']} {row['stderr'][:200]!r}")
                    warmup_output[side] = row["stdout"]
            samples = {side: [] for side in sides}
            order = ["reference", "candidate"]
            for index in range(args.samples):
                for side in (reversed(order) if index % 2 else order):
                    row = run_one(measure, sides[side], argv, workload, work, cold=(mode == "cold"))
                    if row["code"] != 0:
                        raise SystemExit(f"{side} {workload} sample failed: {row['code']} {row['stderr'][:200]!r}")
                    samples[side].append(row)
            stdout_equal = (
                samples["reference"][0]["stdout"] == samples["candidate"][0]["stdout"]
                if workload != "startup-cold" and workload != "startup-warm"
                else None
            )
            results[workload] = {
                "argv": argv,
                "page_cache": (
                    "cold-binary: posix_fadvise(POSIX_FADV_DONTNEED) on the target executable before each sample; "
                    "OS page cache otherwise in its normal state"
                    if mode == "cold"
                    else "warm-target: one warmup invocation before sampling; OS page cache in its normal state"
                ),
                "samples_per_binary": args.samples,
                "warmup_per_binary": args.warmup,
                "stdout_equal": stdout_equal,
                "reference": {
                    "wall_ms": percentiles([row["wall_ms"] for row in samples["reference"]]),
                    "peak_rss_kib": percentiles([row["kib"] for row in samples["reference"]]),
                },
                "candidate": {
                    "wall_ms": percentiles([row["wall_ms"] for row in samples["candidate"]]),
                    "peak_rss_kib": percentiles([row["kib"] for row in samples["candidate"]]),
                },
            }
    report = {
        "platform": platform.platform(),
        "samples_per_workload": args.samples,
        "page_cache_policy": "formal cold only on the target executable via posix_fadvise; warm runs one warmup; OS cache otherwise warm",
        "installs": installs,
        "workloads": results,
    }
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps(report, indent=2) + "\n")
    print(f"platform: {report['platform']}")
    print(f"{'install':10} {'bytes':>12} {'gzip-9':>12} {'zstd-19':>12}")
    for side in ("reference", "candidate"):
        item = installs[side]
        zstd = item["download_bytes"]["zstd-19"]
        print(f"{side:10} {item['bytes']:12} {item['download_bytes']['gzip-9']:12} {str(zstd):>12}")
    print(f"\n{'workload':14} {'side':10} {'wall p50/p95 ms':>20} {'rss p50/p95 KiB':>20}")
    for workload, row in results.items():
        for side in ("reference", "candidate"):
            wall = row[side]["wall_ms"]
            rss = row[side]["peak_rss_kib"]
            print(f"{workload:14} {side:10} {wall['p50']:9.2f}/{wall['p95']:<9.2f} {rss['p50']:9}/{rss['p95']:<9}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
