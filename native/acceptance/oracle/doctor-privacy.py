"""Exercise doctor directory repair through its real approval prompt."""

import contextlib
import json
import os
from pathlib import Path
import pty
import stat
import subprocess
import sys
import tempfile


def run_case(binary: Path, *, report: bool, terminal: bool, answer: bytes) -> None:
    # /tmp/opencode can be group-writable; this needs a private ancestry beneath sticky /tmp.
    with tempfile.TemporaryDirectory(prefix="doctor-privacy-", dir="/tmp") as directory:
        home = Path(directory)
        data = home / ".local/share/lando"
        target = home / ".cache/lando/web-reports" if report else data
        target.mkdir(parents=True)
        before = 0o755 if report else 0o777
        target.chmod(before)
        marker = target / "contents"
        marker.write_text("untouched")
        marker.chmod(0o600)
        fake = home / "bin"
        fake.mkdir()
        sudo_hit = home / "sudo-hit"
        sudo = fake / "sudo"
        sudo.write_text(f"#!/bin/sh\n: > '{sudo_hit}'\nexit 90\n")
        sudo.chmod(0o700)
        env = {
            "HOME": directory,
            "PATH": f"{fake}:/usr/bin:/bin",
            "LANG": "C.UTF-8",
            "LANDO_CONFIG__TELEMETRY__ENABLED": "false",
            "TERM": "dumb",
        }
        argv = [binary, "doctor", "--fix", "--section=lando-roots", "--format=json"]
        with contextlib.ExitStack() as stack:
            stdin = stderr = subprocess.DEVNULL
            if terminal:
                master, slave = pty.openpty()
                stack.callback(os.close, master)
                stack.callback(os.close, slave)
                stdin = stderr = slave
                os.write(master, answer + b"\n")
            result = subprocess.run(argv, cwd=home, env=env, stdin=stdin,
                                    stderr=stderr, stdout=subprocess.PIPE, timeout=20, check=False)
        document = json.loads(result.stdout)
        name = "web-report-storage" if report else "database-admin-seed-root"
        check = next(row for row in document["result"]["checks"] if row["name"] == name)
        approved = terminal and answer == b"y"
        expected_mode = (0o700 if report else 0o755) if approved else before
        expected_outcome = "recovered" if approved else ("failed" if terminal else "skipped-manual")
        assert check["context"].get("fixOutcome") == expected_outcome, check
        assert check["status"] == ("pass" if approved else "warn"), check
        assert result.returncode == 0, document
        assert stat.S_IMODE(target.stat().st_mode) == expected_mode, target
        assert marker.read_text() == "untouched"
        assert stat.S_IMODE(marker.stat().st_mode) == 0o600
        assert not sudo_hit.exists()


if __name__ == "__main__":
    executable = Path(sys.argv[1]).resolve(strict=True)
    for report_directory in (False, True):
        run_case(executable, report=report_directory, terminal=True, answer=b"y")
        run_case(executable, report=report_directory, terminal=True, answer=b"n")
        run_case(executable, report=report_directory, terminal=False, answer=b"")
    print("Doctor privacy: six approval, denial, and no-terminal cases passed")
