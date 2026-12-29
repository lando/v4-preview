"""Run the read-only gate independently of create and disk transaction tests."""
import os
from pathlib import Path
import sys
import tempfile

from fixture.disk.compare import reference_suite


if __name__ == "__main__":
    if len(sys.argv) != 1 or sys.platform != "linux" or os.uname().machine != "x86_64":
        raise RuntimeError("Linux x86-64 only, no arguments")
    with tempfile.TemporaryDirectory(dir="/tmp") as directory:
        outcome = reference_suite(Path(directory), dry_run_only=True)
        if outcome != dict(matched=8, layouts=12, refused=14, unsafe=8):
            raise RuntimeError("incomplete dry-run checks")
        print(outcome)
