"""Build only local, pinned fixtures. Compare the pure SDK with the reference encoder."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

from ownership import check_owner

HERE = Path(__file__).resolve().parent
SDK = HERE.parent
sys.path.insert(0, str(SDK.parent))
from fixtures import environment

SOURCE = "48d4e918701ed311fcef13826167c09619fdc4f2"
BUN = "323303f7f3d43ff465f76d452a6a3a4a95c1493f76a4441b3f819f9a4e197f63"
BLOOD = "f6f1c44da629d35f7fc79dfb3fe16bbc4ed8aaeaba0877659229b579e2413f40"
GREETING = "f31c010b24bed12b013302e69eff05c3bae3e5e28525943136dc0202f46711a3"
COLLISION = "8391ca950e36a86d382529454e45e7d99b008fa358d3d653f01280d0c452f4c8"
STATUS = {"greet": 0, "about": 0, "invalid": 2, "SIGINT": 130, "SIGTERM": 143, "SIGHUP": 129, "cancel": 1}


def verify(path, expected):
    with open(path, "rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != expected:
            raise ValueError(f"Unexpected build input {path}")


def reference(root, source, bun, env):
    verify(bun, BUN)
    if subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=source, text=True).strip() != SOURCE:
        raise ValueError("Unexpected reference revision")
    if subprocess.check_output(["git", "status", "--porcelain"], cwd=source):
        raise ValueError("Modified reference source")
    text = (HERE / "oracle.ts.in").read_text().replace("SOURCE/", json.dumps(str(source))[1:-1] + "/")
    (root / "oracle.ts").write_text(text)
    binary = root / "oracle"
    subprocess.run([bun, "build", "--no-install", "--compile", "oracle.ts", "--outfile", binary],
                   cwd=root, env=env, timeout=90, check=True)
    rows = subprocess.check_output([binary], cwd=root, env=env, timeout=30).splitlines()
    expected = {}
    for row in rows:
        mode, status, envelope = row.split(b"\t")
        expected[mode.decode()] = int(status), envelope
    if len(rows) != len(STATUS) or {k: v[0] for k, v in expected.items()} != STATUS:
        raise AssertionError("Invalid reference control")
    return expected


def build(root):
    verify(shutil.which("blood"), BLOOD)
    verify(SDK / "test/greeting.json", GREETING)
    verify(SDK / "test/collision.json", COLLISION)
    sdk, probe = root / "sdk", root / "probe"
    sdk.mkdir()
    probe.mkdir()
    for path in SDK.glob("*.blood"):
        shutil.copy(path, sdk)
    shutil.copy(HERE / "main.blood.in", probe / "main.blood")
    (root / "workspace.blood").write_text('Workspace { toolchain: "0.0.26", members: ["sdk", "probe"] }')
    (probe / "package.blood").write_text(
        'Package { name: "probe", caps: [.Env, .Stdio], deps: [Dep { name: "sdk", caps: [] }] }')
    for name in ("empty", "admitted"):
        if name == "admitted":
            payload = subprocess.check_output([sys.executable, "-B", SDK / "pack.py", "--fixtures"])
            (sdk / "approved.blood").write_bytes(payload)
            shutil.copy(HERE / "fixture_tests.blood.in", sdk / "fixture_tests.blood")
        for args in (["lint"], ["test"], ["build", "probe.main", "--release", "-o", name]):
            subprocess.run(["blood", "--frozen", *args], cwd=root, check=True, timeout=120)


def check(root, expected, env):
    def run(binary, mode):
        p = subprocess.run([root / binary, mode], cwd=root, env=env, input=b"", capture_output=True, timeout=10)
        return p.returncode, p.stdout, p.stderr

    for mode, (status, envelope) in expected.items():
        if run("empty", mode) != (2, b"", b""):
            raise AssertionError(("unadmitted", mode))
        command = "demo:about" if mode == "about" else "demo:greet"
        init = dict(_tag=f"cli-{command}-init", commandId=command, invocationId="1")
        terminal = dict(init, _tag=f"cli-{command}-{'error' if status else 'run'}", exitCode=status)
        if status:
            terminal["failureTag"] = "CommandInputValidationError" if mode == "invalid" else "Interrupted"
        lines = [json.dumps(event, separators=(",", ":")).encode() for event in (init, terminal)]
        wanted = b"\n".join([*lines, envelope, b""])
        if run("admitted", mode) != (status, wanted, b""):
            raise AssertionError(("lifecycle mismatch", mode))
    if run("admitted", "external") != (2, b"", b""):
        raise AssertionError("Unknown operation accepted")
    print("7 exact encoder comparisons, 4 interruption mappings, 14 projected events, 8 refusals")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("source", "bun"):
        parser.add_argument(name, type=lambda p: Path(p).resolve(strict=True))
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        env = environment(tmp)
        expected = reference(root, args.source, args.bun, env)
        build(root)
        check(root, expected, env)
        check_owner(root, env)
