"""Exercise the installed executable, away from its source and compiler."""
import argparse
import difflib
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

from fixtures import environment

ROOT = Path(__file__).resolve().parent


def invoke(binary, args):
    with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
        p = subprocess.run([binary, *args], cwd=tmp, env=environment(tmp), stdin=subprocess.DEVNULL,
                           timeout=20, capture_output=True)
        return p.returncode, p.stdout, p.stderr


def compare(binary, reference):
    cases = [
        "", "--help", "-h", "help", "help --all", "--color=always --help",
        "version", "meta:version", "-V", "-v", "--version", "version --",
        "version --help", "meta:version -h", "help version", "--version --format=json",
        "version --format yaml", "version --format table", "version --format ndjson",
        "-j version", "version --json", "version --json=core", "version --json=platform,core",
        "version --json=foo", "version --renderer json", "version --color never",
        "version --json=core,core", "version --json=core,unknown", "version --format=yaml --json=core",
        "version --format=yaml --json", "version --format=text --json=core", "version --json=foo.bar",
        "version --format=yaml --json=foo", "version -abc --format yaml", "--help --version", "--version --help",
        "version --format=text --json", "help -v", "help --version -j", "help info --version",
        "plugin -h", "app --help", "--help app", "--version start", "version extra", "version --bad", "version --format json --bad",
        "version --format json extra", "version --color bad", "version --format json --color bad",
        "version --renderer bad", "version --log-level bad", "version --format",
        "--format bad --version", "--bad", "no-such-xyz", "--format json no-such-xyz",
    ]
    topics = "app apps meta plugin global recipes scratch agent snapshots sources storage templates"
    cases.extend("help " + topic for topic in topics.split())
    failures = []
    for case in cases:
        expected = invoke(reference, case.split())
        actual = invoke(binary, case.split())
        if expected != actual:
            failures.append(case)
            print(f"{case!r} expected exit {expected[0]}, got {actual[0]}")
            for a, b in zip(expected[1:], actual[1:]):
                print("".join(difflib.unified_diff(a.decode().splitlines(True),
                                                   b.decode().splitlines(True)))[:800])
    print(f"{len(cases) - len(failures)}/{len(cases)} reference comparisons passed")
    if failures:
        raise SystemExit(f"Failed comparisons: {failures}")


def smoke(binary):
    stamp = os.environ.get("LANDO_CORE_VERSION", "4.0.0-dev+native")
    for command in ["--version", "-V", "-v", "version", "meta:version"]:
        if invoke(binary, [command]) != (0, (stamp + "\n").encode(), b""):
            raise SystemExit(f"Unexpected output from {command}")
    code, out, err = invoke(binary, ["--help"])
    if code or err or not out.startswith(f"Lando  {stamp}  linux-x64\n".encode()) or b"COMMON\n" not in out:
        raise SystemExit("Root help failed")
    code, out, err = invoke(binary, ["version", "--json=core"])
    if code or err or json.loads(out) != dict(apiVersion="v4", command="meta:version", ok=True,
                                             result={"core": stamp}, warnings=[], deprecations=[]):
        raise SystemExit("Version projection failed")
    code, out, err = invoke(binary, ["version", "--bad"])
    if code != 2 or out or b"UnknownCliFlagError" not in err:
        raise SystemExit("Invalid flag accepted or misreported")
    print("Relocated executable smoke passed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--baseline", type=Path)
    options = parser.parse_args()
    with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
        install = shutil.copytree(ROOT / "dist", Path(tmp) / "install")
        smoke(install / "lando")
        if options.baseline:
            compare(install / "lando", options.baseline.resolve(strict=True))
