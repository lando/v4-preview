"""Exercise synthetic task output through both a pipe and a private PTY."""
import os
import pty
import subprocess
import sys
import termios
import tty

binary = sys.argv[1]
pipe = subprocess.run([binary, "tasks"], env={}, capture_output=True, timeout=5, check=True)
assert not pipe.stdout
assert pipe.stderr == """▼ Build (2 steps)
[web] start: Web
[web] 50%
[web] ✓ complete: Ready (1.3s)
[db] start: DB
[db] ✗ fail: Offline (exit 2) (40ms)
[db]   ↳ Retry
▶ failed (1 ✓ · 1 ✗) (1.3s)
▼ Build (2 steps)
[web] start: Web
▶ interrupted (0 ✓ · 0 ✗) (100ms)
""".encode()

master, slave = pty.openpty()
try:
    tty.setraw(slave)
    if hasattr(termios, "tcsetwinsize"):
        termios.tcsetwinsize(slave, (24, 80))
    run = subprocess.run([binary, "tasks"], env={}, stdout=subprocess.PIPE, stderr=slave,
                         stdin=subprocess.DEVNULL, timeout=5, check=True)
    assert not run.stdout
    os.set_blocking(master, False)
    output = bytearray()
    while True:
        try:
            output.extend(os.read(master, 8192))
        except BlockingIOError:
            break
finally:
    os.close(master)
    os.close(slave)


def patch(up, *lines):
    return (f"\033[{up}A" if up else "") + "".join("\r\033[2K" + line + "\r\n" for line in lines)


# The detail disappears on success. Erase its stale row, move back up and
# replace only the DB suffix. The interrupted tree starts on a fresh line.
expected = (
    patch(0, "╭─ Build", "│ · Web", "│   50%", "│ ◌ DB", "╰─ 1/2 running")
    + patch(4, "│ ✓ Ready  1.3s", "│ ◌ DB", "╰─ 0/2 running", "") + "\033[1A"
    + patch(2, "│ · DB", "╰─ 1/2 running")
    + patch(2, "│ ✗ Offline (exit 2)  40ms", "│   ↳ Retry", "╰─ 0/2 running")
    + patch(1, "╰─ 1 ok · 1 failed  1.3s")
    + patch(0, "╭─ Build", "│ · Web", "╰─ interrupted  100ms")
)
assert output == expected.encode(), output

reader, writer = os.pipe()
os.close(reader)
try:
    failed = subprocess.run([binary, "tasks"], env={}, stdout=subprocess.PIPE, stderr=writer, timeout=5)
    assert failed.returncode == 141 and not failed.stdout
finally:
    os.close(writer)
print("Pipe, broken pipe and raw PTY task snapshots passed")
