"""Cross-compile Lando on Linux x64 for the other five targets, without root or a vendor SDK.

    cross.py setup            download the pinned headers, import libraries and QEMU
    cross.py check            compile every C source for every target (seconds)
    cross.py build TARGET..   build lando.main, all targets by default (minutes each)

A result shows that a target compiles and links. It is not evidence that the program runs there.
Set LANDO_CROSS_LLVM to a directory with clang, ld.lld, ld64.lld and lld-link, version 19 or
newer, unless they are on PATH.
"""

import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import time
import urllib.request

from toolchain import DARWIN_DEPLOYMENT_TARGET, TRIPLES, check_machine, verify

NATIVE = Path(__file__).resolve().parents[1]
ROOT = NATIVE / ".local/cross"
TARGETS = ("linux-arm64", "darwin-arm64", "darwin-x64", "windows-x64", "windows-arm64")
UBUNTU = "https://snapshot.ubuntu.com/ubuntu/20261201T000000Z/pool/"
ARM64_PACKAGES = {
    "main/g/glibc/libc6_2.39-0ubuntu8.12_arm64.deb": "2578bc27d4e077f5e93c283d2502bc693c516d9590a20a27840b548a4d436820",
    "main/g/glibc/libc6-dev_2.39-0ubuntu8.12_arm64.deb": "b8411b504a468c19a2acf4ff38a2015997853d078138afac76ff89c9599794b2",
    "main/g/gcc-13/libgcc-13-dev_13.3.0-6ubuntu2~24.04.1_arm64.deb": "609a9410d9a1f25a1cb7847de92ee9f438336a0a3a82d282c3686f52ddd61526",
    "main/g/gcc-14/libgcc-s1_14.2.0-4ubuntu2~24.04.1_arm64.deb": "5b191f79ad985a9a653dbba45214619f729f9178a9bdf92f7c68db06c50d070b",
    "main/l/linux/linux-libc-dev_6.8.0-151.151_arm64.deb": "e9fe154b8357bfdba61fe4f95690be4aaccdc8fe14e08571dc396633185a170f",
}
QEMU = {"universe/q/qemu/qemu-user-static_8.2.2+ds-0ubuntu1.20_amd64.deb": "e94a0792dcb65442162635e5c59edde797de30e883e3b6f41927cb9fcdd1dcb2"}
# Zig ships redistributable Darwin and mingw-w64 UCRT headers and builds the Windows import libraries.
ZIG = "zig-x86_64-linux-0.17.1"
ZIG_SHA256 = "3581863e3cbcfd0fce0efc682ce7e9e93da96668a977791d356a26d2a7e9b17a"
WINDOWS_LIBS = ("ws2_32", "bcrypt", "advapi32", "userenv", "ntdll", "shell32", "ole32", "crypt32", "secur32",
                "iphlpapi", "shlwapi", "psapi", "dbghelp", "api-ms-win-core-synch-l1-2-0")
WINDOWS_ARCH = {"windows-x64": "x86_64", "windows-arm64": "aarch64"}
CLANG = r'''#!/bin/bash
# Gives clang the headers and libraries of the target it is asked for.
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
cross=${here%/bin} clang="@LLVM@/clang" args=() link=1 source=
@LIBRARY_PATH@
for a in "$@"; do case $a in -c|-E|-S|-fsyntax-only|-v|--version) link=;; *.c) source=1;; esac; done
case " $* " in
*aarch64-unknown-linux-gnu*) args=(--sysroot="$cross/linux-arm64");;
*-apple-*)
    [[ " $* " == *' -isysroot '* ]] || args=(-isysroot "$cross/macos-sdk")
    # Blood signs the program itself, but only over a signature the linker wrote.
    [[ -z $link ]] || args+=(-fuse-ld=lld --ld-path="$here/ld64.lld" -Wl,-adhoc_codesign);;
*-windows-msvc*)
    dir=$cross/windows-x64
    if [[ " $* " == *aarch64-pc-windows* ]]; then dir=$cross/windows-arm64; fi
    if [[ -n $link ]]; then
        mapfile -t libs < "$dir/link.txt"
        exec "$clang" "-Wl,/libpath:$dir" "$@" "${libs[@]/#/$dir/}" -Wl,/lldmingw
    elif [[ -n $source ]]; then
        # The mingw-w64 headers want their own environment name. Both use the same C ABI.
        exec "$clang" -isystem "$cross/@ZIG@/lib/libc/include/any-windows-any" -D_UCRT -D_WIN32_WINNT=0x0a00 "${@/pc-windows-msvc/w64-windows-gnu}"
    fi;;
esac
exec "$clang" "${args[@]}" "$@"
'''


def fetch(url, digest):
    path = ROOT / "downloads" / url.rsplit("/", 1)[1]
    if not path.exists():
        print("Downloading", path.name, flush=True)
        partial = path.with_suffix(".partial")
        with urllib.request.urlopen(url, timeout=300) as response, partial.open("wb") as out:
            shutil.copyfileobj(response, out)
        verify(partial, digest)
        partial.rename(path)
    verify(path, digest)
    return path


def executable(path, text):
    path.write_text(text)
    path.chmod(0o755)


def llvm():
    chosen = os.environ.get("LANDO_CROSS_LLVM")
    if chosen is None:
        found = shutil.which("ld64.lld")
        chosen = str(Path(found).resolve().parent) if found else ""
    bin_dir = Path(chosen).expanduser()
    missing = [name for name in ("clang", "ld.lld", "ld64.lld", "lld-link") if not (bin_dir / name).is_file()]
    if not chosen or missing:
        raise SystemExit("Set LANDO_CROSS_LLVM to an LLVM 19 bin directory with clang, ld.lld, ld64.lld and lld-link.")
    return bin_dir


def install_tools():
    bin_dir = llvm()
    libraries = [path for path in (bin_dir.parent / "lib", bin_dir.parents[1] / "x86_64-linux-gnu") if path.is_dir()]
    environment = f'export LD_LIBRARY_PATH="{":".join(map(str, libraries))}"'
    tools = ROOT / "bin"
    tools.mkdir()
    executable(tools / "clang", CLANG.replace("@LLVM@", str(bin_dir)).replace("@LIBRARY_PATH@", environment).replace("@ZIG@", ZIG))
    for name in ("ld.lld", "ld64.lld", "lld-link"):
        executable(tools / name, f'#!/bin/sh\n{environment}\nexec "{bin_dir / name}" "$@"\n')


def install_macos():
    libc = ROOT / ZIG / "lib/libc"
    sdk = ROOT / "macos-sdk"
    (sdk / "usr/lib").mkdir(parents=True)
    shutil.copytree(libc / "include/any-darwin-any", sdk / "usr/include")
    # LLVM 19 rejects architectures it has not heard of.
    stub = re.sub(r",\s*arm64e\.x1-\w+", "", (libc / "darwin/libSystem.tbd").read_text())
    (sdk / "usr/lib/libSystem.tbd").write_text(re.sub(r"arm64e\.x1-\w+,\s*", "", stub))
    version = DARWIN_DEPLOYMENT_TARGET
    (sdk / "SDKSettings.json").write_text(json.dumps({"CanonicalName": f"macosx{version}", "Version": version,
        "MaximumDeploymentTarget": f"{version}.99"}))


def install_windows(target):
    """Take what Zig links a C program with: startup code, runtime and import libraries."""
    out = ROOT / target
    out.mkdir()
    source = ROOT / "empty.c"
    source.write_text("int main(void) { return 0; }\n")
    cache = str(ROOT / "zig-cache")
    env = {**os.environ, "ZIG_VERBOSE_LINK": "1", "ZIG_GLOBAL_CACHE_DIR": cache, "ZIG_LOCAL_CACHE_DIR": cache}
    result = subprocess.run([ROOT / ZIG / "zig", "cc", "-target", f"{WINDOWS_ARCH[target]}-windows-gnu", source,
                             "-o", out / "empty.exe", *(f"-l{name}" for name in WINDOWS_LIBS)],
                            env=env, cwd=ROOT, capture_output=True, text=True)
    lines = [line for line in result.stderr.splitlines() if line.startswith("lld-link")]
    if result.returncode or not lines:
        raise SystemExit(result.stderr[-2000:])
    names = []
    for word in lines[-1].split():
        path = ROOT / word  # Zig names its cache relative to the working directory.
        if path.is_relative_to(cache) and path.name not in ("empty.obj", "ubsan_rt.lib"):
            shutil.copyfile(path, out / path.name)
            names.append(path.name)
    if "kernel32.lib" not in names:
        raise SystemExit(f"Zig linked no import libraries for {target}")
    (out / "link.txt").write_text("".join(f"{name}\n" for name in names))
    # Blood asks for the Microsoft runtime by name. The libraries above provide it.
    for name in ("ucrt", "vcruntime", "msvcrt", "libcmt", "oldnames", "synchronization", "legacy_stdio_definitions"):
        (out / f"{name}.lib").write_bytes(b"!<arch>\n")


def setup():
    if (ROOT / "ready").exists():
        raise SystemExit(f"Already set up. Remove {ROOT} to start again.")
    (ROOT / "downloads").mkdir(parents=True, exist_ok=True)
    for name in ("bin", "linux-arm64", "qemu", "macos-sdk", *WINDOWS_ARCH):
        shutil.rmtree(ROOT / name, ignore_errors=True)
    install_tools()
    for packages, name in ((ARM64_PACKAGES, "linux-arm64"), (QEMU, "qemu")):
        for package, digest in packages.items():
            subprocess.run(["dpkg-deb", "-x", fetch(UBUNTU + package, digest), ROOT / name], check=True)
    (ROOT / "linux-arm64/lib").symlink_to("usr/lib")
    with tarfile.open(fetch(f"https://ziglang.org/download/0.17.1/{ZIG}.tar.xz", ZIG_SHA256)) as archive:
        archive.extractall(ROOT, filter="tar")
    install_macos()
    for target in WINDOWS_ARCH:
        install_windows(target)
    (ROOT / "ready").touch()
    print("Ready", ROOT)


def require_setup():
    if not (ROOT / "ready").exists():
        raise SystemExit("Run `python3 -B platform/cross.py setup` first.")


def sources():
    """The C sources of each package in the product, with its include directories."""
    for package in ("cli", "state", ".local/fetch", ".local/http1", ".local/templates"):
        text = (NATIVE / package / "package.blood").read_text()
        lists = {key: re.findall(r'"([^"]+)"', body) for key, body in re.findall(r"(c_sources|include_dirs): \[([^\]]*)\]", text)}
        yield NATIVE / package, lists["c_sources"], lists.get("include_dirs", [])


def check():
    require_setup()
    start = time.monotonic()
    count = failed = 0
    jobs = []
    # Without it clang assumes a macOS too old for thread-local storage.
    env = {**os.environ, "MACOSX_DEPLOYMENT_TARGET": DARWIN_DEPLOYMENT_TARGET}
    for target in TARGETS:
        for directory, files, includes in sources():
            command = [ROOT / "bin/clang", f"--target={TRIPLES[target]}", "-fsyntax-only", "-Werror=implicit-function-declaration",
                       "-w", *(f"-I{directory / path}" for path in includes)]
            jobs.append((target, len(files), subprocess.Popen([*command, *files], cwd=directory, env=env, stdout=subprocess.PIPE,
                                                                  stderr=subprocess.STDOUT, text=True)))
        while len(jobs) >= 5:
            target_name, size, process = jobs.pop(0)
            count, failed = count + size, failed + report(target_name, process)
    for target_name, size, process in jobs:
        count, failed = count + size, failed + report(target_name, process)
    if failed:
        raise SystemExit(f"C sources do not compile for every target ({failed} packages failed)")
    print(f"{count} C compilations for {', '.join(TARGETS)} passed in {time.monotonic() - start:.0f} s")


def report(target, process):
    output, _ = process.communicate()
    if process.returncode:
        print(f"{target}:\n{output}", file=sys.stderr)
    return process.returncode != 0


def copy_source():
    """Another target's SDK engine archive must not replace the one the x64 build links."""
    out = ROOT / "source/native"
    shutil.rmtree(out, ignore_errors=True)
    skipped = {NATIVE / "dist", NATIVE / ".local/cross", NATIVE / ".local/blood", NATIVE / "cli/sdk_engine", NATIVE / "platform/.local"}
    shutil.copytree(NATIVE, out, symlinks=True,
                    ignore=lambda directory, names: [name for name in names if Path(directory) / name in skipped or name == "__pycache__"])
    return out


def build(targets):
    require_setup()
    workspace = copy_source()
    env = {**os.environ, "PATH": f"{ROOT / 'bin'}:{os.environ['PATH']}", "BLOOD_CC": str(ROOT / "bin/clang"), "BLOOD_CPU": "generic",
           "BLOOD_OFFLINE": "1", "BLOOD_MACOSX_SDK": str(ROOT / "macos-sdk"), "MACOSX_DEPLOYMENT_TARGET": DARWIN_DEPLOYMENT_TARGET}
    out = ROOT / "out"
    out.mkdir(exist_ok=True)
    failed = []
    for target in targets:
        start = time.monotonic()
        binary = out / (f"lando-{target}" + (".exe" if target.startswith("windows-") else ""))
        binary.unlink(missing_ok=True)
        # The archive is empty here: only Linux x64 has the SDK engine.
        subprocess.run(["bash", "sdk/runtime/build-product.sh", target], cwd=workspace, env=env, check=True)
        result = subprocess.run([NATIVE / ".local/blood/blood", "--all-errors", "--db", ROOT / f"db-{target}", "--frozen", "build", "lando.main",
                                 "--offline", "--target", TRIPLES[target], "--release", "--opt", "z", "-o", binary], cwd=workspace, env=env)
        took = f"{time.monotonic() - start:.0f} s"
        if result.returncode:
            failed.append(target)
            print(f"{target}: failed after {took}", flush=True)
            continue
        check_machine(binary, target)
        print(f"{target}: cross-compiled, {binary.stat().st_size} bytes, {took}", flush=True)
    if failed:
        raise SystemExit(f"Did not build: {', '.join(failed)}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("command", choices=("setup", "check", "build"))
    parser.add_argument("targets", nargs="*", metavar="TARGET")
    options = parser.parse_args()
    if sys.platform != "linux" or os.uname().machine != "x86_64":
        raise SystemExit("Cross builds need a Linux x64 host.")
    if options.targets and options.command != "build" or not set(options.targets) <= set(TARGETS):
        parser.error(f"targets for build are {', '.join(TARGETS)}")
    if options.command == "build":
        build(options.targets or TARGETS)
    else:
        {"setup": setup, "check": check}[options.command]()
