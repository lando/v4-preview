"""Opt-in Linux test supervisor. No SDK host is selected or imported here."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile

from test_manifest import build_validator, reference_cases, sample, wire

HERE = Path(__file__).resolve().parent
PINS = {
    "probe.blood": "973bf10a63ceec1c02b56b4ada501adeb6cc3e18ac16811be777294661d1f56a",
    "validate.blood": "c157043e8fcf6c766928819e4b58fbedae381720623714ca08ec9acb0ce7b7fd",
}


def main():
    if len(sys.argv) != 1 or sys.platform != "linux" or os.uname().machine != "x86_64":
        raise RuntimeError("No arguments. Linux x86-64 only.")
    with tempfile.TemporaryDirectory(dir="/tmp") as stage:
        root = Path(stage)
        validator = build_validator(root, PINS)
        plans, replies = [], {}
        for fields, (digest, size) in reference_cases():
            case = sample(**fields)
            answers = case["answers"]
            plans.append(dict(answers=answers, digest=digest, byteLength=size))
            replies[answers] = case["proposal"]
        table = root / "replies.json"
        table.write_bytes(wire(replies))
        python = Path("/usr/bin/python3").resolve(strict=True)
        stdlib = Path("/usr/lib") / python.name
        command = ["/usr/bin/bwrap", "--unshare-all", "--as-pid-1", "--new-session",
                   "--die-with-parent", "--cap-drop", "ALL", "--clearenv",
                   "--ro-bind", "/usr/lib/x86_64-linux-gnu", "/lib/x86_64-linux-gnu",
                   "--ro-bind", "/usr/lib64", "/lib64",
                   "--ro-bind", python, "/usr/bin/python3", "--ro-bind", stdlib, stdlib,
                   "--ro-bind", HERE / "supervisor.py", "/supervisor.py",
                   "--ro-bind", HERE / "synthetic.py", "/synthetic.py",
                   "--ro-bind", validator, "/verify", "--ro-bind", table, "/replies.json",
                   "--proc", "/proc", "--size", "1048576", "--tmpfs", "/tmp",
                   "--remount-ro", "/tmp", "--remount-ro", "/", "--chdir", "/tmp",
                   "/usr/bin/python3", "-I", "-B", "-S", "/supervisor.py"]
        subprocess.run(command, input=wire(plans), env={}, timeout=60, check=True)


if __name__ == "__main__":
    main()
