"""Linux, Python 3.11+. Run with paths to version-matched native and reference CLIs."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
import errno
import os
import subprocess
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


def run(binary, command, width, streams, settings, *, status=0):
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
                                    start_new_session=True)
            if result.returncode != status:
                raise SystemExit(f"Expected exit {status}, got {result.returncode}")
        return tuple(readers[i].result() if i in readers else data
                     for i, data in enumerate((result.stdout, result.stderr), 1))
