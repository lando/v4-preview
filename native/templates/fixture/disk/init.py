"""Compile only the fixture projection, then run the pinned reference in tmpfs."""
from hashlib import sha256
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

from fixture.disk.compare import ROOT, check, isolated_suite, pinned_suite

HERE = Path(__file__).resolve().parent


def main():
    check.require(sys.platform == "linux" and os.uname().machine == "x86_64" and len(sys.argv) == 1,
                  "Linux x86-64 only, no arguments")
    source = ROOT.parents[1] / "core/src/recipes/builtin/empty/source.ts"
    check.require(sha256(source.read_bytes()).hexdigest() ==
                  "ddcbb4a4413477b234ba0c40765544d0b029f45417ea9c1d364b16d104912def", "recipe drift")
    with tempfile.TemporaryDirectory(dir="/tmp") as directory:
        stage = Path(directory)
        suite = pinned_suite(stage)
        for name in ("empty.py", "readonly.py"):
            shutil.copyfile(HERE / name, suite / name)
        shutil.copyfile(HERE / "empty.blood", stage / "empty.blood")
        (stage / "package.blood").write_text(
            'Package { name: "empty", toolchain: "0.0.26", caps: [.Env, .Stdio] }\n')
        for args in (["test", "--release"], ["build", "empty.main", "--release", "-o", "suite/prepare"]):
            subprocess.run(["blood", "--frozen", *args], cwd=stage, check=True, timeout=120)
        print(isolated_suite(suite, "empty", b""))


if __name__ == "__main__":
    main()
