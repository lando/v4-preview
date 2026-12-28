"""Linux. Measure complete CLI process wall time and peak RSS on disposable inputs."""
from hashlib import sha256
from pathlib import Path
from stat import S_ISDIR, S_ISREG
from subprocess import run
from tempfile import TemporaryDirectory
from time import perf_counter_ns
import argparse
import re

from test import VERSION, refresh, setup

TAB = ["__internal:complete", "1", "bash", "1", "lando", "li"]


HEADER = b"lando-completion 1 none\n"
LIST = b"list\tList Lando apps applied across discovered providers on this host.\n"
# The two help screens intentionally differ. Pin stdout bytes without copying entire screens.
NATIVE_HELP = {
    "d8582b08d09444af19032d2ed869a0d8ee7ac9a7f754838917bbd1f20df38fd1",  # standalone
    "428108836690fd696eec9ce1fefbf4d92b6794aa9df90587a4b369f34a60a7dc",  # unified with demo
}
REFERENCE_HELP = {"362ef7b94fc59deecb9d0947757e5dd374f46c1c07a64cf9e8eaed3015c20f11"}


def snapshot(root):
    entries = {}
    for path in (root, *root.rglob("*")):
        info = path.lstat()
        if not (S_ISDIR(info.st_mode) or S_ISREG(info.st_mode)):
            raise AssertionError(f"Unexpected fixture entry: {path}")
        digest = sha256(path.read_bytes()).digest() if S_ISREG(info.st_mode) else None
        entries[path] = (info.st_ino, info.st_ctime_ns, info.st_mtime_ns, digest)
    return entries


def invoke(binary, args, cwd, env):
    start = perf_counter_ns()
    result = run([binary, *args], cwd=cwd, env=env, capture_output=True, check=True, timeout=10)
    return (perf_counter_ns() - start) / 1e6, result.stdout, result.stderr


def checked(binary, args, cwd, env, expected, timer=None):
    root = Path(env["HOME"]).parent
    before = snapshot(root)
    command = [timer, "-f", "peak-KiB=%M", binary, *args] if timer else [binary, *args]
    elapsed, out, err = invoke(command[0], command[1:], cwd, env)
    if snapshot(root) != before:
        raise AssertionError(f"Fixture changed during {command}")
    if isinstance(expected, set):
        if sha256(out).hexdigest() not in expected:
            raise AssertionError((command, "unexpected help", out))
    elif out != expected:
        raise AssertionError((command, expected, out))
    if timer:
        match = re.fullmatch(rb"peak-KiB=(\d+)\n", err)
        if match:
            return int(match[1])
    elif not err:
        return elapsed
    raise AssertionError((command, "unexpected stderr", err))


def benchmark(root, binaries, timer):
    env, app, outside = setup(root)

    def measure(label, cwd, args, expected):
        outputs = (expected, expected) if isinstance(expected, bytes) else expected
        samples = [[], []]
        for i in range(43):
            for j in (i % 2, 1 - i % 2):
                elapsed = checked(binaries[j], args, cwd, env, outputs[j])
                if i >= 3:
                    samples[j].append(elapsed)
        for binary, times, output in zip(binaries, samples, outputs):
            times.sort()
            rss = max(checked(binary, args, cwd, env, output, timer) for _ in range(3))
            print(label, binary.name, f"{(times[19]+times[20])/2:.3f}", f"{times[37]:.3f}", rss, flush=True)

    for binary in binaries:
        print("bytes", binary.name, binary.stat().st_size)
        with TemporaryDirectory() as folder:
            empty, _, place = setup(Path(folder))
            print("first-outside-ms", binary.name, checked(binary, TAB, place, empty, HEADER + LIST))
    print("case binary p50_ms p95_ms peak_KiB")
    measure("version", outside, ["--version"], (VERSION + "\n").encode())
    measure("help-different-output", outside, ["--help"], (NATIVE_HELP, REFERENCE_HELP))
    measure("outside", outside, TAB, HEADER + LIST)
    measure("missing", app, TAB, HEADER + LIST)
    refresh(binaries[1], app, env)
    measure("fresh", app, TAB, HEADER + b"lint\tRun lint\n" + LIST)
    measure("services", app, TAB[:3] + ["3", "lando", "logs", "--service", ""], HEADER + b"cache\nweb\n")
    source = app / ".lando.yml"
    source.write_text(source.read_text().replace("lint", "tidy"))
    measure("stale", app, TAB, HEADER + LIST)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("native", type=Path)
    parser.add_argument("reference", type=Path)
    parser.add_argument("--time", type=Path, default=Path("/usr/bin/time"))
    options = parser.parse_args()
    with TemporaryDirectory() as directory:
        benchmark(Path(directory), [options.native.resolve(), options.reference.resolve()], options.time.resolve())
