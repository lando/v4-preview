"""Prove the request budget covers Unix connect, not only the HTTP exchange."""

import errno
import os
import socket
import subprocess
import tempfile
from pathlib import Path


def connect_budget_checks(probe: Path) -> tuple[tuple[str, bool, str], ...]:
    with (
        tempfile.TemporaryDirectory(dir="/tmp") as root,
        socket.socket(socket.AF_UNIX) as listener,
        socket.socket(socket.AF_UNIX) as queued,
        socket.socket(socket.AF_UNIX) as overflow,
    ):
        path = os.path.join(root, "full.sock")
        listener.bind(path)
        listener.listen(0)
        queued.connect(path)
        overflow.setblocking(False)
        result = overflow.connect_ex(path)
        if result != errno.EAGAIN:
            return (("fill Unix listen queue", False, f"connect_ex={result}"),)
        args = [str(probe), "stream", path, "/info"]
        try:
            deadline = subprocess.run([*args, "100"], text=True, capture_output=True, timeout=1)
            deadline_result = ("deadline covers a full Unix listen queue",
                               deadline.returncode == 1 and "Timeout" in deadline.stderr, deadline.stderr.strip())
        except subprocess.TimeoutExpired:
            deadline_result = ("deadline covers a full Unix listen queue", False, "100 ms budget exceeded 1 s")

        read_end, write_end = socket.socketpair()
        with read_end, write_end:
            fd = read_end.fileno()
            with subprocess.Popen([*args, "0", str(fd)], stderr=subprocess.PIPE,
                                  text=True, pass_fds=(fd,)) as child:
                try:
                    _, stderr = child.communicate(timeout=0.1)
                    cancel_result = ("cancel_fd interrupts Unix connect", False, f"returned before cancellation: {stderr}")
                except subprocess.TimeoutExpired:
                    write_end.sendall(b"x")
                    try:
                        _, stderr = child.communicate(timeout=1)
                        cancel_result = ("cancel_fd interrupts Unix connect",
                                         child.returncode == 1 and "Cancelled" in stderr, stderr.strip())
                    except subprocess.TimeoutExpired:
                        child.kill()
                        child.communicate()
                        cancel_result = ("cancel_fd interrupts Unix connect", False, "still blocked after cancellation")
        return deadline_result, cancel_result
