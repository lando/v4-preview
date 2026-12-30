#!/usr/bin/env python3
"""Build version binaries with and without the embedded helper payload and compare size, startup and RSS."""
import argparse
import json
import os
import resource
import shutil
import statistics
import subprocess
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
NATIVE = HERE.parent


def percentile(values, p):
    ordered = sorted(values)
    k = max(0, min(len(ordered) - 1, int(round((p / 100.0) * (len(ordered) - 1)))))
    return ordered[k]


def measure(binary, runs):
    times = []
    rss = []
    for _ in range(runs):
        before = time.perf_counter()
        proc = subprocess.Popen([str(binary)], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        _, status, usage = os.wait4(proc.pid, 0)
        elapsed = (time.perf_counter() - before) * 1000.0
        out = proc.stdout.read()
        proc.stdout.close(); proc.stderr.close()
        proc.returncode = os.waitstatus_to_exitcode(status) if hasattr(os, "waitstatus_to_exitcode") else status
        if proc.returncode != 0 or out != b"4.0.0-dev+native\n":
            raise SystemExit(f"unexpected version output from {binary}: {out!r} status {proc.returncode}")
        times.append(elapsed)
        rss.append(usage.ru_maxrss)
    return {
        "median_ms": round(statistics.median(times), 3),
        "p95_ms": round(percentile(times, 95), 3),
        "median_rss_kb": int(statistics.median(rss)),
    }


BASE_MAIN = '''namespace measure_base

pub fn main() -> u8 needs { std.sys.Stdio } {
    match try std.sys.Stdio.write_out("4.0.0-dev+native\\n") {
        .Ok(_) => 0,
        .Err(_) => 1,
    }
}
'''

EMBED_MAIN = '''namespace measure_embedded

pub fn main() -> u8 needs { std.sys.Env, std.sys.Fs, std.sys.Stdio, std.sys.Process, std.sys.Clock } {
    let args = std.os.args()
    if args.len() > 0 && args[0] == "--extract" {
        if args.len() < 3 { return 2 }
        provide { std.sys.Host, std.os.Libc, helper_payload.EmbeddedPayload } {
            return match router.resolve_container_helper_from_payload(args[1].clone(), args[2].clone()) {
                .Ok(_) => 0,
                .Err(_) => 1,
            }
        }
    }
    provide { helper_payload.EmbeddedPayload } {
        match try std.sys.Stdio.write_out("4.0.0-dev+native\\n") {
            .Ok(_) => 0,
            .Err(_) => 1,
        }
    }
}
'''


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--runs", type=int, default=30)
    parser.add_argument("--work", default=None)
    parser.add_argument("--keep", action="store_true")
    parser.add_argument("--dist", default=str(NATIVE.parent / "core/container-helper/dist"))
    args = parser.parse_args()
    work = Path(args.work or tempfile.mkdtemp(prefix="helper-payload-measure-"))
    work.mkdir(parents=True, exist_ok=True)
    for name in ["plan", "platform", "router"]:
        dest = work / name
        if dest.exists(): shutil.rmtree(dest)
        shutil.copytree(NATIVE / name, dest)
    payload = work / "helper-payload"
    if payload.exists(): shutil.rmtree(payload)
    shutil.copytree(HERE, payload, ignore=shutil.ignore_patterns("payload.c", "__pycache__"))
    subprocess.run(["python3", str(payload / "embed.py"), "--dist", args.dist], check=True)
    (work / "workspace.blood").write_text(
        'Workspace { toolchain: "0.0.26", members: ["plan", "platform", "router", "helper-payload", "measure-base", "measure-embedded"] }\n'
    )
    base = work / "measure-base"; base.mkdir()
    (base / "package.blood").write_text('Package { name: "measure-base", version: "0.1.0", entry: "measure_base.main", caps: [.Stdio] }\n')
    (base / "main.blood").write_text(BASE_MAIN)
    embedded = work / "measure-embedded"; embedded.mkdir()
    (embedded / "package.blood").write_text(
        'Package { name: "measure-embedded", version: "0.1.0", entry: "measure_embedded.main", '
        'caps: [.Clock, .Env, .Fs, .Net, .Process, .Random, .Stdio, .Tty], ffi: Ffi {}, '
        'deps: [Dep { name: "router", caps: [.Clock, .Env, .Fs, .Net, .Process, .Random, .Stdio], allow_ffi: true }, '
        'Dep { name: "helper-payload", caps: [.Clock, .Env, .Fs, .Net, .Process, .Random, .Stdio], allow_ffi: true }] }\n'
    )
    (embedded / "main.blood").write_text(EMBED_MAIN)
    blood = str(NATIVE / ".local/blood/blood")
    env = dict(os.environ, BLOOD_TOOLCHAIN="0.0.26", PATH=str(Path.home() / ".local/opt/blood-clang/bin") + os.pathsep + os.environ.get("PATH", ""))
    base_bin = work / "version-base"
    embed_bin = work / "version-embedded"
    subprocess.run([blood, "build", "measure_base.main", "--release", "-o", str(base_bin)], cwd=work, check=True, env=env)
    subprocess.run([blood, "build", "measure_embedded.main", "--release", "-o", str(embed_bin)], cwd=work, check=True, env=env)
    result = {
        "base_bytes": base_bin.stat().st_size,
        "embedded_bytes": embed_bin.stat().st_size,
        "delta_bytes": embed_bin.stat().st_size - base_bin.stat().st_size,
        "base": measure(base_bin, args.runs),
        "embedded": measure(embed_bin, args.runs),
    }
    print(json.dumps(result, indent=2))
    if not args.keep and not args.work:
        shutil.rmtree(work)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
