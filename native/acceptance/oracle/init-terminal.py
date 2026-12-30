#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
# Run: python3 -B init-terminal.py /absolute/path/to/lando
"""Drive actual init prompts through a PTY, including the pre-write veto."""
from __future__ import annotations

from dataclasses import dataclass
import errno
import fcntl
import os
from pathlib import Path
import pty
import select
import signal
import struct
import subprocess
import sys
import tempfile
import termios
from time import monotonic


@dataclass(frozen=True)
class Input:
    prompt: bytes
    reply: bytes | None


def run_in_terminal(binary: Path, app: Path, args: list[str], inputs: list[Input]) -> tuple[int, bytes]:
    """Wait for each actual prompt before entering an answer or interrupting."""
    with tempfile.TemporaryDirectory(dir="/tmp/opencode", prefix="init-terminal-home-") as home:
        master, slave = pty.openpty()
        try:
            fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))
            env = {"HOME": home, "PATH": "/usr/bin:/bin", "TERM": "xterm-256color", "LANDO_TELEMETRY": "0"}
            with subprocess.Popen([binary, "init", "--renderer=plain", *args], cwd=app, env=env,
                                  stdin=slave, stdout=slave, stderr=slave) as proc:
                os.close(slave)
                slave = -1
                data = b""
                next_input = 0
                cursor = 0
                deadline = monotonic() + 20
                try:
                    while monotonic() < deadline:
                        if not select.select([master], [], [], max(0.0, deadline - monotonic()))[0]:
                            break
                        try:
                            chunk = os.read(master, 65536)
                        except OSError as error:
                            if error.errno != errno.EIO:
                                raise
                            break
                        if not chunk:
                            break
                        data += chunk
                        if next_input < len(inputs):
                            step = inputs[next_input]
                            seen = data.find(step.prompt, cursor)
                            if seen < 0:
                                continue
                            assert not (app / ".lando.yml").exists(), data
                            if step.reply is None:
                                proc.send_signal(signal.SIGINT)
                            else:
                                os.write(master, step.reply)
                            cursor = seen + len(step.prompt)
                            next_input += 1
                    assert next_input == len(inputs), data
                    return proc.wait(timeout=2), data
                finally:
                    if proc.poll() is None:
                        proc.kill()
        finally:
            os.close(master)
            if slave >= 0:
                os.close(slave)


def verify(binary: Path) -> None:
    with tempfile.TemporaryDirectory(dir="/tmp/opencode", prefix="init-terminal-") as folder:
        root = Path(folder)
        for scenario in ("picker", "answers", "skip", "accept", "interrupt"):
            app = root / scenario
            app.mkdir()
            if scenario == "picker":
                code, output = run_in_terminal(binary, app, [],
                                               [Input(b"value or index", b"empty\r"), Input(b"App name", b"picked\r")])
                assert code == 0, output
                assert "name: picked\n" in (app / ".lando.yml").read_text(encoding="utf-8")
            elif scenario == "answers":
                code, output = run_in_terminal(binary, app, ["--recipe=rails"],
                                               [Input(b"App name", b"demo\r"), Input(b"value or index", b"invalid\r"),
                                                Input(b"value or index", b"2\r")])
                assert code == 0, output
                text = (app / ".lando.yml").read_text(encoding="utf-8")
                assert "name: demo\n" in text and "database: sqlite" in text
                assert (app / "Gemfile").is_file()
            elif scenario == "interrupt":
                code, output = run_in_terminal(binary, app, ["--recipe=empty"], [Input(b"App name", None)])
                assert code in (130, -signal.SIGINT) and not (app / ".lando.yml").exists(), output
            else:
                scaffold = app / "hugo.toml"
                scaffold.write_bytes(b"My existing project\n")
                answer = b"yes\r" if scenario == "accept" else b"\r"
                code, output = run_in_terminal(binary, app, ["--recipe=hugo"],
                                               [Input(b"App name", b"\r"),
                                                Input(b"Create only the Landofile?", answer)])
                assert scaffold.read_bytes() == b"My existing project\n"
                assert not (app / "content").exists()
                if scenario == "accept":
                    assert code == 0 and (app / ".lando.yml").is_file(), output
                else:
                    assert code == 1 and not (app / ".lando.yml").exists(), output
    print("Terminal init accepted typed options, honored the reduced-scaffold veto, and released on SIGINT")


if __name__ == "__main__":
    verify(Path(sys.argv[1]).resolve(strict=True))
