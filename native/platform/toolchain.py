"""Build-time tooling for Blood 0.0.26. No Python dependency in the installed CLI."""

import argparse
from contextlib import ExitStack
import hashlib
import os
from pathlib import Path
import platform
import runpy
import shutil
import struct
import sys
import subprocess
import tarfile
import tempfile
import urllib.request
import zipfile

if sys.version_info < (3, 12):
    raise SystemExit("Python 3.12+ required for Path.is_junction()")

HERE = Path(__file__).resolve().parent
VERSION = "0.0.26"
BASE = f"https://github.com/anomalyco/blood/releases/download/v{VERSION}/blood-{VERSION}-"
ARCHIVES = {
    "windows-x64": ("windows-x86_64.zip", "99ce754484151e748bb0a02d67c5e2889c25ba56f1b1a805a28bc4d96d3f3cbb"),
    "linux-x64": ("linux-x86_64.tar.gz", "48d8559540831112ae35d5699db990eec5176566eee8e3ac29505fd34e62c1e6"),
    "linux-arm64": ("linux-arm64.tar.gz", "5dfb7513c951b806aa32caf6c2bfedefd07e509571634624f5f27062ad219870"),
    "darwin-arm64": ("macos-arm64.tar.gz", "d057a989731a975d68da322a5cee546b72dff5a0553ae9a7df0bf3cdbe2bf028"),
}
NOTICES = {
    "LICENSE": "b1fe69afe2f6fe0884efc8936dab69bbdf3a319b3828a965ee1304fbd6a60021",
    "THIRD-PARTY-NOTICES.md": "0920dac6e3c806e9d752e8ce3a78fa1b67db77ad0dd921880f85cd349963d9d5",
    "UNICODE-LICENSE.txt": "e7a93b009565cfce55919a381437ac4db883e9da2126fa28b91d12732bc53d96",
}
TRIPLES = {
    "darwin-arm64": "aarch64-apple-darwin",
    "darwin-x64": "x86_64-apple-darwin",
    "linux-arm64": "aarch64-unknown-linux-gnu",
    "linux-x64": "x86_64-unknown-linux-gnu",
    "windows-arm64": "aarch64-pc-windows-msvc",
    "windows-x64": "x86_64-pc-windows-msvc",
}


def host():
    arch = platform.machine().lower()
    arch = {"amd64": "x64", "x86_64": "x64", "aarch64": "arm64"}.get(arch, arch)
    name = f"{platform.system().lower()}-{arch}"
    if name not in ARCHIVES:
        raise SystemExit(f"No pinned native Blood compiler for {name}")
    return name


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def verify(path, expected):
    if digest(path) != expected:
        raise SystemExit(f"SHA-256 mismatch for {path.name}")


def payload(root):
    """Count the logical bytes of every installed file, including license notices."""
    files = {}
    for path in sorted(root.rglob("*")):
        if path.is_symlink() or path.is_junction() or not (path.is_file() or path.is_dir()):
            raise SystemExit(f"Expected regular package files: {path}")
        if path.is_file():
            files[path.relative_to(root)] = (path.stat().st_size, digest(path))
    return files


def linker_note(binary):
    # Blood auto-selects LLD from PATH. Inspect the artifact before reporting a linker.
    readelf = shutil.which("readelf")
    if readelf:
        result = subprocess.run([readelf, "-p", ".comment", binary], capture_output=True)
        for line in result.stdout.decode(errors="replace").splitlines():
            if "Linker:" in line:
                return line.split("Linker:", 1)[1].strip()
    return "unrecorded"


def _elf_executable(stream, header):
    """Distinguish ELF64 executables from relocatables and shared libraries."""
    kind, entry, table = struct.unpack_from("<H6xQQ", header, 16)
    if kind == 2:  # ET_EXEC
        return True
    stride, count = struct.unpack_from("<HH", header, 54)
    size = stream.seek(0, os.SEEK_END)
    if kind != 3 or not entry or stride != 56 or table + count * stride > size:
        return False
    interpreter = soname = False
    for index in range(count):
        stream.seek(table + index * stride)
        segment, offset, length = struct.unpack("<I4xQ16xQ", stream.read(40))
        if offset + length > size:
            return False
        if segment == 3:  # PT_INTERP
            interpreter = length > 0
        elif segment == 2:  # PT_DYNAMIC
            stream.seek(offset)
            for _ in range(length // 16):
                tag, value = struct.unpack("<QQ", stream.read(16))
                if tag == 0:  # DT_NULL
                    break
                if tag == 0x6FFFFFFB and value & 0x08000000:  # DT_FLAGS_1, DF_1_PIE
                    return True  # Includes static PIE without an interpreter.
                if tag == 14:  # DT_SONAME
                    soname = True
    # Older linkers omit DF_1_PIE. Some shared libraries (libc) also have PT_INTERP.
    return interpreter and not soname


def check_machine(path, target):
    """Check the format and machine of a thin executable before staging it."""
    with path.open("rb") as stream:
        header = stream.read(64)
        machine = None
        if len(header) == 64 and header.startswith(b"MZ"):
            stream.seek(int.from_bytes(header[60:], "little"))
            pe = stream.read(26)
            flags = int.from_bytes(pe[22:24], "little")
            executable = flags & 0x0002 and not flags & 0x2000  # Executable image, not a DLL
            if pe.startswith(b"PE\0\0") and pe[24:] == b"\x0b\x02" and executable:
                code = int.from_bytes(pe[4:6], "little")
                machine = {0x8664: "windows-x64", 0xAA64: "windows-arm64"}.get(code)
        elif len(header) == 64 and header.startswith(b"\x7fELF\x02\x01"):
            if _elf_executable(stream, header):
                machine = {62: "linux-x64", 183: "linux-arm64"}.get(int.from_bytes(header[18:20], "little"))
        elif len(header) >= 32 and header.startswith(b"\xcf\xfa\xed\xfe"):
            cpu, kind = struct.unpack_from("<I4xI", header, 4)
            if kind == 2:  # MH_EXECUTE
                machine = {0x1000007: "darwin-x64", 0x100000C: "darwin-arm64"}.get(cpu)
    if machine != target:
        raise SystemExit(f"Expected {target}, got {machine or 'unknown format'} at {path}")


DARWIN_DEPLOYMENT_TARGET = "15.0"


def check_package_binary(path, target):
    check_machine(path, target)
    if not target.startswith("darwin-"):
        return

    major, minor = map(int, DARWIN_DEPLOYMENT_TARGET.split("."))
    expected = (1, major << 16 | minor << 8)  # PLATFORM_MACOS, packed minos
    error = f"Malformed or ambiguous Mach-O deployment metadata at {path}"
    with path.open("rb") as stream:
        header = stream.read(32)
        count, size = struct.unpack_from("<II", header, 16)
        end = 32 + size
        if end > path.stat().st_size or count > size // 8:
            raise SystemExit(error)
        deployment = None
        for _ in range(count):
            offset = stream.tell()
            if offset + 8 > end:
                raise SystemExit(error)
            command, length = struct.unpack("<II", stream.read(8))
            if length < 8 or length % 8 or offset + length > end:
                raise SystemExit(error)
            if command in (0x24, 0x25, 0x2F, 0x30):  # LC_VERSION_MIN_* (legacy)
                raise SystemExit(error)
            if command == 0x32:  # LC_BUILD_VERSION
                if deployment is not None or length < 24:
                    raise SystemExit(error)
                platform, minos, _, tools = struct.unpack("<IIII", stream.read(16))
                if length != 24 + 8 * tools:
                    raise SystemExit(error)
                deployment = (platform, minos)
            stream.seek(offset + length)
        if stream.tell() != end:
            raise SystemExit(error)
        if deployment is None:
            raise SystemExit(f"Missing Mach-O LC_BUILD_VERSION at {path}")
        if deployment != expected:
            platform, minos = deployment
            version = f"{minos >> 16}.{minos >> 8 & 0xFF}.{minos & 0xFF}"
            raise SystemExit(
                f"Expected macOS {DARWIN_DEPLOYMENT_TARGET} deployment, "
                f"got platform {platform}, minos {version} at {path}"
            )


def compiler(root, target):
    return root / ("bin/blood.exe" if target == "windows-x64" else "blood")


def unpack_windows(release, root):
    # The pinned ZIP normalizes entry times. Blood's K2 proof store needs the
    # exact original timestamps, in archive order (tools/install/install.ps1).
    if os.name == "nt":
        path = str(root.resolve())
        root = Path("\\\\?\\UNC\\" + path[2:] if path.startswith("\\\\") else "\\\\?\\" + path)
    meta = ".blood-proof-mtimes"
    files = [entry for entry in release.infolist() if entry.filename != meta]
    proofs = [entry for entry in files if not entry.is_dir()
              and entry.filename.startswith("share/blood/std-store/k2-std/")
              and "/proofs/" in entry.filename]
    times = release.read(meta)
    if not proofs or len(times) != 8 * len(proofs):
        raise SystemExit("Blood K2 proof timestamp count mismatch")
    release.extractall(root, members=files)
    for proof, (ticks,) in zip(proofs, struct.iter_unpack("<q", times), strict=True):
        if not 0 < ticks <= 3155378975999999999:
            raise SystemExit("Invalid Blood proof timestamp")
        ns = (ticks - 621355968000000000) * 100  # .NET ticks to Unix nanoseconds
        path = root / proof.filename
        os.utime(path, ns=(ns, ns))
        if path.stat().st_mtime_ns != ns:
            raise SystemExit("Filesystem lost Blood proof timestamp precision")
    print(f"Verified {len(proofs)} Blood proof timestamps")


def unpack(target, archive, root):
    verify(archive, ARCHIVES[target][1])
    if target == "windows-x64":
        with zipfile.ZipFile(archive) as release:
            unpack_windows(release, root)
    else:
        with tarfile.open(archive) as release:
            release.extractall(root, filter="data")
    check_machine(compiler(root, target), target)
    for name, digest in NOTICES.items():
        verify(root / name, digest)


def compiler_env():
    env = {**os.environ, "BLOOD_TOOLCHAIN": "local", "BLOOD_OFFLINE": "1", "BLOOD_CPU": "generic"}
    env.pop("BLOOD_STD_STORE", None)
    return env


def check_version(exe):
    if not exe.is_file():
        raise SystemExit(f"Missing {exe}. Run toolchain.py setup first.")
    version = subprocess.check_output([exe, "--version"], text=True, env=compiler_env()).strip()
    if not version.startswith(f"blood {VERSION} "):
        raise SystemExit(f"Unexpected compiler version {version}")


def setup(archive):
    target = host()
    local = HERE / ".local"
    dest = local / target
    if local.is_symlink() or dest.is_symlink() or dest.exists():
        raise SystemExit(f"Refusing symlink or existing install at {dest}")
    local.mkdir(exist_ok=True, mode=0o700)
    with tempfile.TemporaryDirectory(dir=local) as stage:
        source = Path(stage) / "release"
        if archive:
            shutil.copyfile(archive, source)
        else:
            with urllib.request.urlopen(BASE + ARCHIVES[target][0], timeout=90) as response:
                with source.open("wb") as out:
                    shutil.copyfileobj(response, out)
        root = Path(stage) / "toolchain"
        unpack(target, source, root)
        check_version(compiler(root, target))
        root.rename(dest)
    print(f"Verified Blood {VERSION} {target}, SHA-256 {ARCHIVES[target][1]}, {len(NOTICES)} notices")
    print(compiler(dest, target))


def install_modes(binary):
    if os.name == "posix":
        notices = binary.parent / "licenses" / "blood"
        for directory in (binary.parent, notices.parent, notices):
            directory.chmod(0o755)
        binary.chmod(0o755)
        for name in NOTICES:
            (notices / name).chmod(0o644)


def check_linux_raw(workspace, target, env):
    """Compile the real raw observation source using the package's C driver."""
    requested = env.get("BLOOD_CC") or "clang"
    driver = shutil.which(requested, path=env.get("PATH"))
    if driver is None:
        raise SystemExit(f"Linux package C compiler {requested!r} unavailable. Set BLOOD_CC to target Clang.")
    # Preserve the executable name: a wrapper or symlink can select target flags by argv[0].
    env["BLOOD_CC"] = os.path.abspath(driver)
    arch = {"linux-x64": "__x86_64__", "linux-arm64": "__aarch64__"}[target]
    source = workspace.resolve() / "cli/raw_observation.c"
    check = f"""#if !defined(__linux__) || !defined({arch}) || !defined(__LP64__)
#error Unexpected Linux target architecture
#endif
#ifndef RAW_LINUX
#error Linux raw observation needs target openat2 and capability headers and SYS_openat2/SYS_capget
#endif
"""
    # Match Blood 0.0.26's CC_SCRUBBED_ENV. An ambient include path could
    # otherwise satisfy this probe but be unavailable while Blood compiles.
    scrubbed = {
        "CPATH", "C_INCLUDE_PATH", "CPLUS_INCLUDE_PATH", "OBJC_INCLUDE_PATH",
        "OBJCPLUS_INCLUDE_PATH", "CCC_OVERRIDE_OPTIONS", "CLANG_CONFIG_PATH",
        "CLANG_CONFIG_FILE_USER_DIR", "CLANG_CONFIG_FILE_SYSTEM_DIR",
        "CL", "_CL_", "EXTERNAL_INCLUDE",
    }
    probe_env = {key: value for key, value in env.items() if key.upper() not in scrubbed}
    result = subprocess.run(
        [env["BLOOD_CC"], f"--target={TRIPLES[target]}", "-O3", "-fsyntax-only",
         "-include", source, "-x", "c", "-"],
        input=check, text=True, cwd=workspace, env=probe_env,
    )
    if result.returncode:
        raise SystemExit(f"Linux raw observation preflight failed for {target}. No package was staged.")


def build(workspace, entry, target, out, *, cc=None, pkg_cache=None):
    current = host()
    root = HERE / ".local" / current
    exe = compiler(root, current)
    check_version(exe)
    if out.exists() or out.is_symlink():
        raise SystemExit(f"Output directory already exists: {out}")
    out.parent.mkdir(parents=True, exist_ok=True)
    name = f"lando-{target}" + (".exe" if target.startswith("windows-") else "")
    with ExitStack() as cleanup:
        stage = cleanup.enter_context(tempfile.TemporaryDirectory(dir=out.parent))
        package = Path(stage).resolve() / "package"
        notices = package / "licenses/blood"
        notices.mkdir(parents=True)
        for filename, digest in NOTICES.items():
            shutil.copyfile(root / filename, notices / filename)
            verify(notices / filename, digest)
        binary = package / name
        env = compiler_env()
        if pkg_cache is not None:
            env["BLOOD_PKG_CACHE"] = str(pkg_cache)
        # Check any entry in the integrated workspace so entry spelling cannot bypass the gate.
        linux_product = target.startswith("linux-") and (
            entry == "lando.main" or (workspace / "cli/package.blood").is_file()
        )
        if cc:
            env["BLOOD_CC"] = os.path.abspath(cc) if linux_product else str(cc.resolve())
        database_args = []
        if linux_product:
            check_linux_raw(workspace, target, env)
            if (workspace / "cli/sdk_eval.c").is_file():
                subprocess.run(["bash", "sdk/runtime/build-product.sh", target, package / "licenses/quickjs"], cwd=workspace, env=env, check=True)
            doctor_source = workspace / "doctor_source.py"
            if doctor_source.is_file() and (workspace / "cli/doctor.blood").is_file():
                runpy.run_path(str(doctor_source))["install_doctor_notice"](workspace, package / "licenses/llhttp")
            # Blood can reuse a C object compiled with different sysroot headers.
            cache = Path(cleanup.enter_context(tempfile.TemporaryDirectory(prefix="lando-build-"))).resolve()
            if cache.is_relative_to(workspace.resolve()):
                raise SystemExit("Set TMPDIR outside the source workspace for Linux packaging.")
            database_args = ["--db", cache]
            env.pop("BLOOD_OBJ_CACHE", None)
        if target.startswith("darwin-"):
            env["MACOSX_DEPLOYMENT_TARGET"] = DARWIN_DEPLOYMENT_TARGET
        subprocess.run(
            [exe, *database_args, "--frozen", "build", entry, "--offline", "--target", TRIPLES[target],
             "--release", "--opt", "z", "-o", binary],
            cwd=workspace, check=True, env=env,
        )
        check_package_binary(binary, target)
        install_modes(binary)
        files = payload(package)
        size, sha = files[Path(name)]
        total = sum(length for length, _ in files.values())
        if target.startswith("linux-"):
            print(f"ELF linker: {linker_note(binary)}")
        package.rename(out)
    print(f"{current} -> {target}  {name}  {size} bytes  {total} including Blood notices")
    print(f"sha256 {sha}  {name}")
    return out / name


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(required=True, dest="command")
    commands.add_parser("setup").add_argument("--archive", type=Path)
    release = commands.add_parser("build")
    release.add_argument("--workspace", type=Path, required=True)
    release.add_argument("--entry", required=True)
    release.add_argument("--target", choices=TRIPLES, required=True)
    release.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    if args.command == "setup":
        setup(args.archive)
    else:
        build(args.workspace, args.entry, args.target, args.out)
