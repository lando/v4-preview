"""Offline clock checks. Only run the verified host executable."""
import argparse
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / "platform"))
from toolchain import TRIPLES, check_machine


def build(directory, target, compiler, flags=()):
    output = directory / (target + (".exe" if target.startswith("windows") else ""))
    if Path(compiler).stem.lower() in {"cl", "clang-cl"}:
        args = ["/nologo", "/std:c11", "/O2", "/W4", "/WX", f"/Fe:{output}"]
    else:
        args = ["-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", "-o", str(output)]
    subprocess.run([compiler, *flags, *args, HERE / "test.c"], cwd=directory, check=True)
    check_machine(output, target)
    return output


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cc", default=os.environ.get("CC", "cl" if os.name == "nt" else "cc"))
    parser.add_argument("--cross", action="append", nargs=2, metavar=("TARGET", "COMPILER"), default=[])
    options = parser.parse_args()
    arch = platform.machine().lower()
    arch = {"amd64": "x64", "x86_64": "x64", "aarch64": "arm64"}.get(arch, arch)
    host = f"{platform.system().lower()}-{arch}"
    if host not in TRIPLES:
        parser.error(f"Unsupported host {host}")
    cross = dict(options.cross)
    if host in cross or cross.keys() - TRIPLES.keys():
        parser.error("Cross target must be a supported non-host platform")
    tools = {
        "linux-x64": "x86_64-linux-gnu-gcc",
        "linux-arm64": "aarch64-linux-gnu-gcc",
        "windows-x64": "x86_64-w64-mingw32-gcc",
        "windows-arm64": "aarch64-w64-mingw32-gcc",
    }
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        binary = build(root, host, options.cc)
        subprocess.run([binary], check=True, cwd=root, timeout=5)
        print(f"{host}: compiled and executed")
        for target in sorted(TRIPLES.keys() - {host}):
            if target in cross:
                build(root, target, cross[target])
            elif target.startswith("darwin-") and sys.platform == "darwin":
                build(root, target, "clang", ["-arch", "arm64" if target.endswith("arm64") else "x86_64"])
            elif target in tools and shutil.which(tools[target]):
                build(root, target, tools[target])
            else:
                print(f"{target}: skipped, no local cross compiler configured")
                continue
            print(f"{target}: cross-linked, architecture verified, not executed")


if __name__ == "__main__":
    main()
