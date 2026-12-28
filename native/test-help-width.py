"""Linux, Python 3.11+. Run with paths to version-matched native and reference CLIs."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
import errno
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import termios

from fixtures import environment


def drain(master):
    data = bytearray()
    try:
        while chunk := os.read(master, 8192):
            data.extend(chunk)
    except OSError as exc:
        if exc.errno != errno.EIO:  # Linux signals the last slave close with EIO.
            raise
    return bytes(data)


def run(binary, command, width, streams, settings):
    with tempfile.TemporaryDirectory() as root, ExitStack() as masters, ThreadPoolExecutor(2) as pool:
        env = environment(root)
        del env["NO_COLOR"]
        env.update(TERM="xterm-256color", SHELL="/bin/bash")
        env.update(settings)
        handles = [subprocess.DEVNULL, subprocess.PIPE, subprocess.PIPE]
        readers = {}
        with ExitStack() as slaves:
            for index in streams:
                master, slave = os.openpty()
                masters.callback(os.close, master)
                slaves.callback(os.close, slave)
                termios.tcsetwinsize(slave, (24, width))
                handles[index] = slave
                if index:
                    readers[index] = pool.submit(drain, master)
            result = subprocess.run([binary, *command.split()], cwd=root, env=env, timeout=15,
                                    stdin=handles[0], stdout=handles[1], stderr=handles[2],
                                    start_new_session=True, check=True)
        return tuple(readers[i].result() if i in readers else data
                     for i, data in enumerate((result.stdout, result.stderr), 1))


def cases():
    all_tty = (0, 1, 2)
    for width, streams, settings in [
        (80, all_tty, {}), (34, all_tty, {}), (132, all_tty, {}),
        (80, all_tty, {"TERM": "dumb"}), (80, all_tty, {"NO_COLOR": "1"}),
        (62, (1,), {}), (80, all_tty, {"COLUMNS": "44"}),
    ]:
        for command in ("--help", "help version", "--color=always help version", "--color=never help version"):
            yield command, width, streams, settings
    yield "--renderer=plain --help", 80, all_tty, {}
    for streams in ((), (2,), (0,)):
        yield "--color=always help version", 34, streams, {"COLUMNS": "44"}
    for settings in ({}, {"COLUMNS": "44"}):
        for command in ("-h", "--help", "help", "help version", "version --help", "--color=always --help"):
            yield command, 0, all_tty, settings


if __name__ == "__main__":
    native, reference = (Path(arg).resolve(strict=True) for arg in sys.argv[1:])
    for count, case in enumerate(cases(), 1):
        expected = run(reference, *case)
        if not expected[0] or expected[1] or run(native, *case) != expected:
            raise SystemExit(f"Help mismatch for {case}")
    print(f"Matched {count} compiled help cases including pipes, split streams and zero-width PTYs")
