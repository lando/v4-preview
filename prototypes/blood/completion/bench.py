"""Linux. Measure complete CLI process wall time and peak RSS on disposable inputs."""
from pathlib import Path
from subprocess import run
from tempfile import TemporaryDirectory
from time import perf_counter_ns
import argparse

from test import refresh, setup

TAB = ["__internal:complete", "1", "bash", "1", "lando", "li"]


def invoke(binary, args, cwd, env):
    start = perf_counter_ns()
    result = run([binary, *args], cwd=cwd, env=env, capture_output=True, check=True, timeout=10)
    return (perf_counter_ns() - start) / 1e6, result.stdout, result.stderr


def benchmark(root, binaries, timer):
    env, app, outside = setup(root)

    def measure(label, cwd, args, parity=True):
        samples = [[], []]
        for i in range(43):
            outputs = []
            for j in (i % 2, 1 - i % 2):
                elapsed, out, err = invoke(binaries[j], args, cwd, env)
                if i >= 3:
                    samples[j].append(elapsed)
                outputs.append((out, err))
            if parity and outputs[0] != outputs[1]:
                raise AssertionError((label, outputs))
        for binary, times in zip(binaries, samples):
            times.sort()
            rss = max(int(invoke(timer, ["-f", "%M", binary, *args], cwd, env)[2]) for _ in range(3))
            print(label, binary.name, f"{(times[19]+times[20])/2:.3f}", f"{times[37]:.3f}", rss, flush=True)

    for binary in binaries:
        print("bytes", binary.name, binary.stat().st_size)
        with TemporaryDirectory() as folder:
            empty, _, place = setup(Path(folder))
            print("first-outside-ms", binary.name, invoke(binary, TAB, place, empty)[0])
    print("case binary p50_ms p95_ms peak_KiB")
    measure("version", outside, ["--version"])
    measure("help-different-output", outside, ["--help"], parity=False)
    measure("outside", outside, TAB)
    measure("missing", app, TAB)
    refresh(binaries[1], app, env)
    measure("fresh", app, TAB)
    measure("services", app, TAB[:3] + ["3", "lando", "logs", "--service", ""])
    source = app / ".lando.yml"
    source.write_text(source.read_text().replace("lint", "tidy"))
    measure("stale", app, TAB)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("native", type=Path)
    parser.add_argument("reference", type=Path)
    parser.add_argument("--time", type=Path, default=Path("/usr/bin/time"))
    options = parser.parse_args()
    with TemporaryDirectory() as directory:
        benchmark(Path(directory), [options.native.resolve(), options.reference.resolve()], options.time.resolve())
