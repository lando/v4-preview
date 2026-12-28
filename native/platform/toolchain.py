"""Build-time tooling for Blood 0.0.26. No Python dependency in the installed CLI."""

import argparse
import hashlib
import os
from pathlib import Path
import platform
import shutil
import struct
import subprocess
import tarfile
import tempfile
import urllib.request
import zipfile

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
        if path.is_symlink() or not (path.is_file() or path.is_dir()):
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


def check_machine(path, target):
    """Check the format and machine of a thin executable before staging it."""
    with path.open("rb") as stream:
        header = stream.read(64)
        machine = None
        if len(header) == 64 and header.startswith(b"MZ"):
            stream.seek(int.from_bytes(header[60:], "little"))
            pe = stream.read(26)
            if pe.startswith(b"PE\0\0") and pe[24:] == b"\x0b\x02":
                code = int.from_bytes(pe[4:6], "little")
                machine = {0x8664: "windows-x64", 0xAA64: "windows-arm64"}.get(code)
        elif header.startswith(b"\x7fELF\x02\x01"):
            machine = {62: "linux-x64", 183: "linux-arm64"}.get(int.from_bytes(header[18:20], "little"))
        elif header.startswith(b"\xcf\xfa\xed\xfe"):
            machine = {0x1000007: "darwin-x64", 0x100000C: "darwin-arm64"}.get(int.from_bytes(header[4:8], "little"))
    if machine != target:
        raise SystemExit(f"Expected {target}, got {machine or 'unknown format'} at {path}")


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


def build(workspace, entry, target, out, *, cc=None, pkg_cache=None):
    current = host()
    root = HERE / ".local" / current
    exe = compiler(root, current)
    check_version(exe)
    if out.exists() or out.is_symlink():
        raise SystemExit(f"Output directory already exists: {out}")
    out.parent.mkdir(parents=True, exist_ok=True)
    name = f"lando-{target}" + (".exe" if target.startswith("windows-") else "")
    with tempfile.TemporaryDirectory(dir=out.parent) as stage:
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
        if cc:
            env["BLOOD_CC"] = str(cc.resolve())
        if target.startswith("darwin-"):
            env["MACOSX_DEPLOYMENT_TARGET"] = "15.0"
        subprocess.run(
            [exe, "--frozen", "build", entry, "--offline", "--target", TRIPLES[target],
             "--release", "--opt", "z", "-o", binary],
            cwd=workspace, check=True, env=env,
        )
        check_machine(binary, target)
        if os.name == "posix":
            for directory in [package, notices.parent, notices]:
                directory.chmod(0o755)
            binary.chmod(0o755)
            for filename in NOTICES:
                (notices / filename).chmod(0o644)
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
