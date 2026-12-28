"""A fresh private PTY for every native probe. Never forward host stdin."""
import fcntl
import os
import pty
import select
import signal
import struct
import subprocess
import sys
import termios
import time

if not __debug__:
    raise RuntimeError("Host checks require Python assertions")

binary = sys.argv[1]
clear = b"\r\x1b[2K"
title = clear + b"Service > "
frame = b"".join(clear + row.encode() + b"\r\n" for row in ("╭─ Prepare", "│ · Web", "╰─ 1/1 running"))
erase = b"\x1b[3A" + (clear + b"\r\n") * 3 + b"\x1b[3A"
plain = "▼ Prepare (1 step)\r\n[web] start: Web\r\n".encode()
initial = frame + erase + plain + title + b"Web"


def read_exact(fd, count):
    data = bytearray()
    while len(data) < count:
        assert select.select([fd], [], [], 2)[0], bytes(data)
        chunk = os.read(fd, count - len(data))
        assert chunk
        data.extend(chunk)
    return bytes(data)


def run(parts, expected_status, moves=(), answer=b"", marked=True, interrupt=None, broken=False):
    master, slave = pty.openpty()
    try:
        pixels = (2491, 1431) if marked else (0, 0)
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, *pixels))
        before = termios.tcgetattr(slave)
        with subprocess.Popen([binary], stdin=slave, stderr=slave, stdout=subprocess.PIPE,
                              env={}, start_new_session=True) as proc:
            try:
                if marked:
                    observed = read_exact(master, len(initial))
                    assert observed == initial
                    active = termios.tcgetattr(slave)
                    assert not active[3] & (termios.ICANON | termios.ECHO | termios.ISIG)
                    if interrupt:
                        proc.send_signal(interrupt)
                    if broken:
                        proc.stdout.close()
                    for part in parts:
                        written = os.write(master, part)
                        assert written == len(part)
                        if len(parts) > 1:
                            time.sleep(0.005)
                if broken:
                    proc.wait(timeout=3)
                    output = b""
                else:
                    output, _ = proc.communicate(timeout=3)
                # Verify the child restored all attributes before any harness cleanup.
                assert termios.tcgetattr(slave) == before
                assert (proc.returncode, output) == (expected_status, answer), (proc.returncode, output)
                if interrupt:
                    return
                expected = b"".join(title + move for move in moves) + (clear if marked else b"")
                observed = read_exact(master, len(expected))
                assert observed == expected
                assert not select.select([master], [], [], 0)[0]
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait()
    finally:
        os.close(master)
        os.close(slave)


def reject_split_viewport():
    # Matching geometry alone must never grant ownership of two distinct PTYs.
    a, incoming = pty.openpty()
    b, outgoing = pty.openpty()
    try:
        for fd in (incoming, outgoing):
            fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 2491, 1431))
        before = termios.tcgetattr(incoming)
        result = subprocess.run([binary], stdin=incoming, stderr=outgoing, stdout=subprocess.PIPE,
                                env={}, start_new_session=True, timeout=3)
        assert result.returncode == 2 and result.stdout == b""
        assert termios.tcgetattr(incoming) == before
        assert not select.select([a, b], [], [], 0)[0]
    finally:
        for fd in (a, incoming, b, outgoing):
            os.close(fd)


reject_split_viewport()
run([], 2, marked=False)
run([b"\r"], 0, answer=b"1\n")
run([b"\x1b", b"[", b"B", b"\r"], 0, [b"DB"], b"2\n")
run([b"\x1bOA\r"], 0, [b"Cache"], b"3\n")
run([b"\x1b[B\x1b[A\r"], 0, [b"DB", b"Web"], b"1\n")
run([b"\x03"], 130)
run([b"\x1b[\x03"], 130)
run([b"\x1b"], 130)
run([b"\x1b["], 2)
run([b"\x1b[200~\r"], 2)
run([b"x\r"], 2)
run([], 124)
run([b"\r"], 1, broken=True)
run([], -signal.SIGINT, interrupt=signal.SIGINT)
run([], -signal.SIGTERM, interrupt=signal.SIGTERM)
print("16 disposable PTY cases passed handoff, selection, cancellation, rejection and restoration checks")
