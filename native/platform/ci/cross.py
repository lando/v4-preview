"""Guard the two jobs of an inactive same-run qualification draft."""

import os
from pathlib import Path
import platform
import re
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import arm64
import handoff
import toolchain


def check_runner(target, mode):
    env = os.environ
    machine = handoff.BUILDERS[target] if mode == "build" else target
    os_name, arch = machine.split("-")
    expected = {"darwin": "macOS", "windows": "Windows"}[os_name]
    if (env["QUALIFICATION_RUNNER"], env["RUNNER_OS"], env["RUNNER_ARCH"]) != (
        "github-hosted", expected, arch.upper()
    ):
        raise SystemExit(f"Expected hosted {machine}")
    if env["GITHUB_REPOSITORY"] != "lando/v4-preview" or env["GITHUB_REF"] != "refs/heads/blood":
        raise SystemExit("Unexpected checkout origin")
    if env["GITHUB_SHA"] != handoff.revision() or " " not in str(Path.cwd()):
        raise SystemExit("Expected exact triggering commit in a path with spaces")
    print(mode, target, platform.platform(), env["ImageVersion"], sys.version)


def qualify(target, mode):
    check_runner(target, mode)
    package = Path(os.environ["GITHUB_WORKSPACE"]) / "handoff"
    if mode == "build":
        if target == "darwin-x64":
            os.environ["BLOOD_CC"] = arm64.output("xcrun", "--find", "clang")
        toolchain.setup(None)
        digest = handoff.produce(package, target)
        # Communicate the trusted digest via Actions job outputs, outside the archive.
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
            output.write(f"sha256={digest}\n")
    elif mode == "execute":
        digest = os.environ["EXPECTED_SHA256"]
        if not re.fullmatch("[0-9a-f]{64}", digest):
            raise SystemExit("Missing or invalid build digest")
        handoff.require_native(target)
        suffix = "node.exe" if target == "windows-arm64" else "bin/node"
        arch = target.split("-")[1]
        cache = Path(os.environ["RUNNER_TOOL_CACHE"])
        node = next(cache.glob(f"node/24.*/{arch}/{suffix}"), None)
        if not node:
            raise SystemExit("Missing native Node 24")
        os.environ["PATH"] = str(node.parent) + os.pathsep + os.environ["PATH"]
        handoff.consume(package, target, digest, execute=True)
    else:
        raise SystemExit("Expected build or execute")


if __name__ == "__main__":
    qualify(*sys.argv[1:])
