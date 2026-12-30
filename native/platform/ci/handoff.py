"""Build or verify trusted, local qualification packages. No artifact transport."""

import argparse
import ctypes
import errno
import hashlib
import json
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
import product
from test import prepare_probe, run_probe
from toolchain import NOTICES, VERSION, build, check_machine, check_package_binary, host, install_modes, payload

BUILDERS = {"darwin-x64": "darwin-arm64", "windows-arm64": "windows-x64"}
QUICKJS_NOTICES = {
    "quickjs/LICENSE": "598fd7fc928e4350abce36e337ba5a1346923c5c692f5be92c3d8e29ddd7c18d",
    "quickjs/COPYRIGHTS": "66edc9a318eec57b6d8cd50a8c071520498c35c6e8ab3167067f19fc15ec258a",
    "quickjs/NOTICE": "c45ea9ad5a03e19f5e00fd9da6b87a79a2df8432f2f5ca487c9f92dd33e9c1ba",
}


def revision():
    repo = HERE.parents[1]
    commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo, text=True).strip()
    changed = subprocess.check_output(
        ["git", "status", "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=none"],
        cwd=repo,
    )
    if changed:
        raise SystemExit("Handoff requires a clean checkout")
    return commit


def binaries(root, target):
    name = "lando-" + target + (".exe" if target.startswith("windows-") else "")
    return root / "probe" / name, root / "cli" / name


def fingerprint(root, target, commit):
    """Compute a portable digest of only the two exact installed file sets."""
    if root.is_symlink() or root.is_junction():
        raise SystemExit("Expected a local handoff directory")
    files = payload(root)
    expected = set()
    probe, cli = binaries(root, target)
    for binary in (probe, cli):
        expected.add(binary.relative_to(root))
        notices = {f"blood/{name}": pin for name, pin in NOTICES.items()}
        if binary == cli:
            notices["llhttp/LICENSE-MIT"] = "ebca854e0134cd256d673627c20499f42577eb74bacf08b9f25b626a73c91277"
            notices["mbedtls/LICENSE"] = "9b405ef4c89342f5eae1dd828882f931747f71001cfba7d114801039b52ad09b"
            notices["mbedtls/TF-PSA-Crypto-LICENSE"] = "da8c58f05f135a9d15e9ffad4ecf854cfcc1f014c8abfd75ba05f62630ccc118"
            if target == "linux-x64":
                notices.update(QUICKJS_NOTICES)
        for name, pin in notices.items():
            path = binary.parent.relative_to(root) / "licenses" / name
            if path not in files or files[path][1] != pin:
                raise SystemExit(f"Invalid notice: {path}")
            expected.add(path)
    if files.keys() != expected:
        raise SystemExit("Unexpected handoff file set")
    for binary in (probe, cli):
        check_package_binary(binary, target)
    record = {path.as_posix(): value for path, value in files.items()}
    data = json.dumps([commit, target, VERSION, record], sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(data.encode()).hexdigest()


def produce(root, target):
    if host() != BUILDERS[target]:
        raise SystemExit(f"Build {target} on {BUILDERS[target]}")
    commit = revision()
    build_pair(root, target, commit)
    digest = fingerprint(root, target, commit)
    if revision() != commit:
        raise SystemExit("Source changed during build")
    print("Cross-built only", target, commit, "SHA-256", digest)
    return digest


def build_pair(root, target, commit):
    root.mkdir()
    with tempfile.TemporaryDirectory(prefix="cross build ") as tmp:
        stage = Path(tmp).resolve()
        workspace = product.prepare(stage / "source", revision=commit)
        cache = stage / "verified packages"
        product.fetch_packages(workspace, cache)
        probe = stage / "probe"
        probe.mkdir()
        prepare_probe(probe, workspace / "platform")
        build(probe, "platform_probe.main", target, root / "probe")
        build(workspace, "lando.main", target, root / "cli", pkg_cache=cache)


def require_native(target):
    if target == "darwin-x64" and sys.platform == "darwin" and platform.machine() == "x86_64":
        translated = ctypes.c_int()
        size = ctypes.c_size_t(ctypes.sizeof(translated))
        query = ctypes.CDLL(None, use_errno=True).sysctlbyname
        rc = query(b"sysctl.proc_translated", ctypes.byref(translated), ctypes.byref(size), None, 0)
        # Intel systems can lack this Apple Silicon translation flag.
        if (rc == 0 and translated.value == 0) or (rc == -1 and ctypes.get_errno() == errno.ENOENT):
            return
    if target == "windows-arm64" and sys.platform == "win32":
        check_machine(Path(sys.executable), target)
        process, native = ctypes.c_ushort(), ctypes.c_ushort()
        query = ctypes.WinDLL("kernel32").IsWow64Process2
        if query(ctypes.c_void_p(-1), ctypes.byref(process), ctypes.byref(native)):
            if (process.value, native.value) == (0, 0xAA64):
                return
    raise SystemExit(f"Native {target} required")


def consume(root, target, expected, *, execute):
    commit = revision()
    if fingerprint(root, target, commit) != expected:
        raise SystemExit("Handoff SHA-256 mismatch")
    if execute:
        require_native(target)
        print("Execution host", platform.platform(), platform.machine())
        run_installed(root, target, commit, expected)
    if revision() != commit:
        raise SystemExit("Source changed during handoff")
    print("Verified handoff", target, commit, expected)


def run_installed(root, target, commit, expected):
    with tempfile.TemporaryDirectory(prefix="handoff ") as tmp:
        stage = Path(tmp).resolve()
        # Execute only verified copies, isolated from any files beside the input.
        copy = stage / "installed"
        for path in payload(root):
            dest = copy / path
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(root / path, dest)
        if fingerprint(copy, target, commit) != expected:
            raise SystemExit("Handoff changed while staging")
        probe, cli = binaries(copy, target)
        install_modes(probe)
        install_modes(cli)
        run_probe(probe, stage, target=target)
        cwd = stage / "empty app"
        cwd.mkdir()
        product.smoke(cli, cwd, target=target)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("build", "verify", "execute"))
    parser.add_argument("target", choices=BUILDERS)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--sha256", help="Trusted build digest supplied separately from the files")
    args = parser.parse_args()
    if args.mode == "build":
        produce(args.directory.resolve(), args.target)
    elif args.sha256:
        consume(args.directory, args.target, args.sha256, execute=args.mode == "execute")
    else:
        parser.error("--sha256 is required for verify and execute")
