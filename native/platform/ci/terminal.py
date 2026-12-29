"""Offline packaged help checks for trusted local Linux or macOS source."""
import argparse
from contextlib import redirect_stdout
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import handoff
import product
import toolchain


def exercise(suite, binary):
    rows = []
    pipes = {}
    lines = {}
    for command, width, streams, settings in suite["cases"]():
        out, err = suite["run"](binary, command, width, streams, settings)
        color = b"\x1b[" in out
        if not out or err:
            raise SystemExit(f"Unexpected streams in case {len(rows) + 1}")
        if command.startswith("--color=always ") and not color:
            raise SystemExit("Forced color absent")
        if command.startswith(("--color=never ", "--renderer=plain ")) and color:
            raise SystemExit("Unexpected color")
        if command == "--color=always help version" and 1 not in streams:
            pipes[streams] = out
        if command == "--help" and not settings and streams == (0, 1, 2):
            lines[width] = out.count(b"\n")
        rows.append(dict(command=command, width=width, tty=streams, settings=settings,
                         color=color, bytes=len(out), sha256=hashlib.sha256(out).hexdigest()))
    if set(pipes) != {(), (0,), (2,)} or len(set(pipes.values())) != 1:
        raise SystemExit("Redirected stdout changed across tty inputs")
    if not lines[34] > lines[80] > lines[132]:
        raise SystemExit("PTY wrapping changed")
    return rows


def report(source, cache):
    if not re.fullmatch("[0-9a-f]{40}", source) or not cache.is_dir():
        raise SystemExit("Supply a full local commit and populated package cache")
    if subprocess.check_output(["git", "cat-file", "-t", source], cwd=toolchain.HERE) != b"commit\n":
        raise SystemExit("Expected a commit")
    runner = handoff.revision()
    target = toolchain.host()
    if not target.startswith(("linux-", "darwin-")):
        raise SystemExit("POSIX PTY required")
    with tempfile.TemporaryDirectory(prefix="terminal check ") as tmp:
        root = Path(tmp)
        workspace = product.prepare(root / "source", revision=source)
        toolchain.verify(workspace / "package.lock", product.LOCK_SHA256)
        exe = toolchain.compiler(toolchain.HERE / ".local" / target, target)
        toolchain.check_version(exe)
        subprocess.run([exe, "--frozen", "pkg", "fetch", "--offline"], cwd=workspace,
                       env={**toolchain.compiler_env(), "BLOOD_PKG_CACHE": str(cache)}, check=True)
        binary = toolchain.build(workspace, "lando.main", target, root / "installed", pkg_cache=cache)
        cwd = root / "empty app"
        cwd.mkdir()
        product.smoke(binary, cwd)
        sys.path.insert(0, str(workspace))
        suite = runpy.run_path(str(workspace / "test-help-width.py"))
        rows = exercise(suite, binary)
        if handoff.revision() != runner:
            raise SystemExit("Qualification checkout changed")
        return dict(source=source, harness=runner, target=target, blood=toolchain.VERSION,
                    profile="generic release opt-z", cases=rows,
                    files={p.as_posix(): {"bytes": n, "sha256": h}
                           for p, (n, h) in toolchain.payload(binary.parent).items()})


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", help="Reviewed local commit SHA")
    parser.add_argument("cache", type=Path)
    args = parser.parse_args()
    os.environ["GIT_NO_LAZY_FETCH"] = "1"
    with redirect_stdout(sys.stderr):
        result = report(args.source, args.cache.resolve())
    print(json.dumps(result, sort_keys=True))
