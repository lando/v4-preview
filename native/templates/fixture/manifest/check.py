"""Opt-in Linux test supervisor. Synthetic receipts or compiled empty SDK selection."""
from hashlib import sha256
import os
import shutil
from pathlib import Path
import subprocess
import sys
import tempfile

from test_manifest import build_validator, canonical_answers, reference_cases, sample, wire

HERE = Path(__file__).resolve().parent
PINS = {
    "probe.blood": "973bf10a63ceec1c02b56b4ada501adeb6cc3e18ac16811be777294661d1f56a",
    "validate.blood": "c157043e8fcf6c766928819e4b58fbedae381720623714ca08ec9acb0ce7b7fd",
}


def build_disabled(root):
    # Match native/sdk/local/build.py's empty selection at 94ccb0e9.
    source = HERE.parents[2] / "sdk/local/disabled.blood.in"
    if source.is_symlink():
        raise RuntimeError("Unexpected disabled host symlink")
    data = source.read_bytes()
    if sha256(data).hexdigest() != (
            "a17ffb165cd7bfeed567c2269b3d40525eedb72136605eefc96d35a8e0354612"):
        raise RuntimeError("SDK disabled source drift")
    compiler = Path(shutil.which("blood")).resolve(strict=True)
    if sha256(compiler.read_bytes()).hexdigest() != (
            "f6f1c44da629d35f7fc79dfb3fe16bbc4ed8aaeaba0877659229b579e2413f40"):
        raise RuntimeError("Blood 0.0.26 compiler drift")
    (root / "main.blood").write_bytes(data)
    (root / "package.blood").write_text(
        'Package { name: "proof", toolchain: "0.0.26", caps: [.Stdio] }')
    subprocess.run([compiler, "--frozen", "build", "proof.main", "--release", "-o", "propose"],
                   cwd=root, timeout=120, check=True)
    return root / "propose"


def main():
    if sys.argv[1:] not in ([], ["--sdk-disabled"]) or sys.platform != "linux" or os.uname().machine != "x86_64":
        raise RuntimeError("Optional --sdk-disabled. Linux x86-64 only.")
    with tempfile.TemporaryDirectory(dir="/tmp") as stage:
        root = Path(stage)
        disabled = bool(sys.argv[1:])
        plans, replies = [], {}
        for fields, (digest, size) in reference_cases():
            answers = wire(canonical_answers(**fields)).decode("ascii")
            plans.append(dict(answers=answers, digest=digest, byteLength=size))
            if not disabled:
                replies[answers] = sample(**fields)["proposal"]
        if disabled:
            mounts = ["--ro-bind", build_disabled(root), "/disabled"]
        else:
            table = root / "replies.json"
            table.write_bytes(wire(replies))
            mounts = ["--ro-bind", HERE / "synthetic.py", "/synthetic.py",
                      "--ro-bind", build_validator(root, PINS), "/verify",
                      "--ro-bind", table, "/replies.json"]
        python = Path("/usr/bin/python3").resolve(strict=True)
        stdlib = Path("/usr/lib") / python.name
        command = ["/usr/bin/bwrap", "--unshare-all", "--as-pid-1", "--new-session",
                   "--die-with-parent", "--cap-drop", "ALL", "--clearenv",
                   "--ro-bind", "/usr/lib/x86_64-linux-gnu", "/lib/x86_64-linux-gnu",
                   "--ro-bind", "/usr/lib64", "/lib64",
                   "--ro-bind", python, "/usr/bin/python3", "--ro-bind", stdlib, stdlib,
                   "--ro-bind", HERE / "supervisor.py", "/supervisor.py",
                   *mounts,
                   "--proc", "/proc", "--size", "1048576", "--tmpfs", "/tmp",
                   "--remount-ro", "/tmp", "--remount-ro", "/", "--chdir", "/tmp",
                   "/usr/bin/python3", "-I", "-B", "-S", "/supervisor.py"]
        command.extend(sys.argv[1:])
        subprocess.run(command, input=wire(plans), env={}, timeout=60, check=True)


if __name__ == "__main__":
    main()
