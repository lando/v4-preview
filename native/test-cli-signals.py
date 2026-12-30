"""Process-level SIGINT using the same handlers linked into lando."""
from __future__ import annotations

import os
import signal
import subprocess
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent


def main() -> int:
    src = ROOT / "cli" / "signals.c"
    with tempfile.TemporaryDirectory(dir="/tmp/opencode") as tmp:
        wait = Path(tmp) / "wait.c"
        wait.write_text(
            src.read_text()
            + """
int main(void) {
    lando_install_signals();
    lando_wait_signal();
    return lando_take_signal() == 2 ? 130 : 1;
}
"""
        )
        bin_path = Path(tmp) / "wait"
        subprocess.run(["cc", "-O1", "-o", str(bin_path), str(wait)], check=True)
        proc = subprocess.Popen([str(bin_path)])
        for _ in range(40):
            time.sleep(0.05)
            if proc.poll() is not None:
                break
            os.kill(proc.pid, signal.SIGINT)
        status = proc.wait(timeout=5)
        if status != 130:
            raise SystemExit(f"expected exit 130, got {status}")
    print("cli-signals SIGINT 130")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
