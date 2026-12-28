"""Native ARM64 qualification on an ephemeral GitHub-hosted runner."""

import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
import product
import toolchain


def output(*args):
    return subprocess.check_output(args, text=True).strip()


def verify_runner(target):
    env = os.environ
    if env.get("QUALIFICATION_RUNNER") != "github-hosted" or env.get("RUNNER_ARCH") != "ARM64":
        raise SystemExit("Expected a GitHub-hosted ARM64 runner")
    expected = {"darwin-arm64": ("macOS", "arm64"), "linux-arm64": ("Linux", "aarch64")}
    if target not in expected or (env.get("RUNNER_OS"), platform.machine()) != expected[target]:
        raise SystemExit(f"Unexpected runner OS or architecture for {target}")
    if toolchain.host() != target or sys.version_info < (3, 12):
        raise SystemExit(f"Expected native Python 3.12+ on {target}")
    head = output("git", "rev-parse", "HEAD")
    if head != env.get("GITHUB_SHA") or " " not in str(Path.cwd()):
        raise SystemExit("Expected the triggering commit in a path with spaces")
    print(head, platform.platform(), env.get("ImageVersion"), sys.version)


def tools(target):
    cache = Path(os.environ["RUNNER_TOOL_CACHE"])
    for node in sorted(cache.glob("node/24.*/arm64/bin/node")):
        if output(node, "-p", "process.arch + ':' + process.versions.node.split('.')[0]") == "arm64:24":
            os.environ["PATH"] = str(node.parent) + os.pathsep + os.environ["PATH"]
            print(node, output(node, "--version"))
            break
    else:
        raise SystemExit("Expected native Node 24 in the hosted tool cache")

    if target == "darwin-arm64":
        if platform.mac_ver()[0].split(".")[0] != "15":
            raise SystemExit("Expected macOS 15")
        clang = output("xcrun", "--find", "clang")
        print(output("xcrun", "--show-sdk-version"))
    else:
        clang = shutil.which("clang-18") or shutil.which("clang")
        if not clang:
            raise SystemExit("Clang is required")
        print(output("getconf", "GNU_LIBC_VERSION"))
    triple = output(clang, "-dumpmachine")
    pattern = "arm64-apple-darwin.*" if target == "darwin-arm64" else "aarch64-([^-]+-)?linux-gnu"
    if not re.fullmatch(pattern, triple):
        raise SystemExit(f"Unexpected Clang target {triple}")
    os.environ["BLOOD_CC"] = clang
    print(output(clang, "--version"))


def requirements(binary):
    if sys.platform == "darwin":
        info = output("xcrun", "vtool", "-show-build", binary)
        print(info)
        if not re.search(r"(?m)^\s*minos\s+15\.0(?:\.0)?\s*$", info):
            raise SystemExit("Expected macOS 15.0 deployment target")
    else:
        info = output("readelf", "--version-info", binary)
        versions = re.findall(r"GLIBC_(\d+(?:\.\d+)+)", info)
        if not versions:
            raise SystemExit("Missing glibc symbol requirements")
        highest = max(versions, key=lambda version: tuple(map(int, version.split("."))))
        print(binary.name, "highest imported glibc symbol version:", highest)


if __name__ == "__main__":
    target = sys.argv[1]
    verify_runner(target)
    tools(target)
    for script in ("test_qualification.py", "ci/test_arm64.py"):
        subprocess.run([sys.executable, "-B", HERE / script], check=True)
    toolchain.setup(None)
    requirements(toolchain.compiler(HERE / ".local" / target, target))
    subprocess.run([sys.executable, "-B", "-u", HERE / "test.py", "--repeat"], check=True)
    product.run(inspect_binary=requirements)
