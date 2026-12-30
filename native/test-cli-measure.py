"""Fresh-process p50/p95 for version, help, a usage error, and recipes."""
from __future__ import annotations

import statistics
import subprocess
import tempfile
import time
from pathlib import Path

from fixtures import environment

ROOT = Path(__file__).resolve().parent
NATIVE = ROOT / "dist" / "lando"
SAMPLES = 11


def timed(binary: Path, argv: list[str], env: dict[str, str], cwd: str) -> float:
    start = time.perf_counter()
    subprocess.run([str(binary), *argv], cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                   timeout=20, capture_output=True)
    return time.perf_counter() - start


def stats(samples: list[float]) -> tuple[float, float]:
    ordered = sorted(samples)
    return ordered[len(ordered) // 2], ordered[int(len(ordered) * 0.95)]


def main() -> int:
    probes = {
        "version": ["version"],
        "help": ["--help"],
        "usage-error": ["version", "--bad"],
        "recipes": ["recipes", "--format=json"],
    }
    with tempfile.TemporaryDirectory(dir="/tmp/opencode") as tmp:
        env = environment(tmp)
        for name, argv in probes.items():
            samples = [timed(NATIVE, argv, env, tmp) for _ in range(SAMPLES)]
            p50, p95 = stats(samples)
            print(f"cli-measure {name} p50={p50:.4f}s p95={p95:.4f}s")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
