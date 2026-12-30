"""Interrupt a process blocked on a socket using the CLI signal pipe."""
from __future__ import annotations

import os
import signal
import subprocess
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SRC = (ROOT / "cli" / "signals.c").read_text()

WAIT = r"""
#include <poll.h>
#include <stdio.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

int main(int argc, char **argv) {
    if (argc != 2) return 1;
    if (!lando_install_signals()) return 1;
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return 1;
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof addr);
    addr.sun_family = AF_UNIX;
    snprintf(addr.sun_path, sizeof addr.sun_path, "%s", argv[1]);
    unlink(addr.sun_path);
    if (bind(fd, (struct sockaddr *)&addr, sizeof addr) != 0) return 1;
    if (listen(fd, 1) != 0) return 1;
    int cancel = lando_cancel_fd();
    struct pollfd fds[2];
    fds[0].fd = fd;
    fds[0].events = POLLIN;
    fds[1].fd = cancel;
    fds[1].events = POLLIN;
    for (;;) {
        int n = poll(fds, 2, -1);
        if (n < 0 && errno == EINTR) continue;
        if (n < 0) return 1;
        if (fds[1].revents & POLLIN) {
            unsigned sig = lando_take_signal();
            return sig == 2 ? 130 : 1;
        }
    }
}
"""


def compile_wait(tmp: Path) -> Path:
    wait = tmp / "wait.c"
    wait.write_text(SRC + WAIT)
    bin_path = tmp / "wait"
    subprocess.run(["cc", "-O1", "-o", str(bin_path), str(wait)], check=True)
    return bin_path


def main() -> int:
    with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
        bin_path = compile_wait(Path(tmp))
        proc = subprocess.Popen([str(bin_path), str(Path(tmp) / "wait.sock")])
        time.sleep(0.05)
        os.kill(proc.pid, signal.SIGINT)
        status = proc.wait(timeout=5)
        if status != 130:
            raise SystemExit(f"first SIGINT expected 130, got {status}")

        proc = subprocess.Popen([str(bin_path), str(Path(tmp) / "wait.sock")])
        time.sleep(0.05)
        os.kill(proc.pid, signal.SIGINT)
        time.sleep(0.05)
        os.kill(proc.pid, signal.SIGINT)
        status = proc.wait(timeout=5)
        if status not in (130, 128 + signal.SIGINT):
            raise SystemExit(f"second SIGINT expected 130 or 130-from-dfl, got {status}")
    print("cli-signals socket poll SIGINT 130")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
