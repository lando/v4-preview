#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
# How to run: python3 native/configure.py (or uv run native/fetch/stage.py).
"""Stage the release C sources for Blood's target compiler, without a host build."""
from __future__ import annotations

import hashlib
import io
import json
import os
import runpy
import tarfile
from pathlib import Path
from typing import Final

RELEASE: Final = "mbedtls-4.1.2"
SHA256: Final = "392215e5e4846df04e2f4c4516079303bd73edde837d8f3e68fb4d4d7ddf0126"
PSA: Final = "tf-psa-crypto"
EVEREST: Final = "drivers/everest/include/tf-psa-crypto/private/everest"
INCLUDES: Final = [
    "include", "library",
    *(f"{PSA}/{p}" for p in (
        "include", "core", "dispatch", "platform", "utilities", "extras",
        "drivers/builtin/include", "drivers/builtin/src", "drivers/everest/include",
        EVEREST, f"{EVEREST}/kremlib", "drivers/p256-m", "drivers/p256-m/p256-m",
    )),
]


def install_notices(root: Path, licenses: Path) -> None:
    """Ship the shared HTTP parser and both TLS licenses from pinned sources."""
    runpy.run_path(str(root / "doctor_source.py"))["install_doctor_notice"](root, licenses / "llhttp")
    notices = licenses / "mbedtls"
    notices.mkdir(parents=True, exist_ok=True)
    if os.name == "posix":
        notices.chmod(0o755)
    for source, name, expected in (
        ("LICENSE", "LICENSE", "9b405ef4c89342f5eae1dd828882f931747f71001cfba7d114801039b52ad09b"),
        (f"{PSA}/LICENSE", "TF-PSA-Crypto-LICENSE", "da8c58f05f135a9d15e9ffad4ecf854cfcc1f014c8abfd75ba05f62630ccc118"),
    ):
        data = (root / ".local/fetch" / source).read_bytes()
        if hashlib.sha256(data).hexdigest() != expected:
            raise SystemExit(f"Invalid Mbed TLS notice: {source}")
        put(notices / name, data)
        if os.name == "posix":
            (notices / name).chmod(0o644)


def put(path: Path, data: bytes) -> None:
    """Preserve timestamps for unchanged compiler inputs. Never follow a staged link."""
    if path.is_symlink():
        raise SystemExit(f"Refusing symlinked input {path}")
    if not path.is_file() or path.read_bytes() != data:
        path.unlink(missing_ok=True)
        path.write_bytes(data)


def sources(root: Path, dest: Path) -> list[str]:
    """The release ships generated sources. Everest includes its fallback C files."""
    archive = (root / "vendor" / f"{RELEASE}.tar.bz2").read_bytes()
    if hashlib.sha256(archive).hexdigest() != SHA256:
        raise SystemExit(f"Expected pinned {RELEASE} release archive")
    units: list[str] = []
    with tarfile.open(fileobj=io.BytesIO(archive), mode="r:bz2") as release:
        for member in release:
            name = member.name.removeprefix(f"{RELEASE}/")
            if not member.isfile() or not name.startswith(("include/", "library/", f"{PSA}/", "LICENSE")):
                continue
            if name.startswith(f"{PSA}/") and name.split("/")[1] not in (
                "include", "core", "dispatch", "platform", "utilities", "extras", "drivers", "LICENSE",
            ):
                continue
            if not name.endswith((".h", ".c", "LICENSE")):
                continue
            path = dest / name
            if any(p.is_symlink() for p in path.parents if p.is_relative_to(dest)):
                raise SystemExit(f"Refusing symlinked directory for {path}")
            path.parent.mkdir(exist_ok=True, parents=True)
            data = release.extractfile(member)
            if data is None:
                raise SystemExit(f"Missing release file {name}")
            put(path, data.read())
            if path.suffix == ".c" and ("/everest/" not in name or path.name in (
                "x25519.c", "Hacl_Curve25519_joined.c",
            )):
                units.append(name)
    if len(units) != 114:
        raise SystemExit("Review Mbed TLS library source selection")
    return sorted(units)


def stage(root: Path) -> None:
    dest = root / ".local/fetch"
    if dest.parent.is_symlink() or dest.is_symlink():
        raise SystemExit("Refusing symlinked fetch staging directory")
    dest.mkdir(exist_ok=True)
    units = sources(root, dest)
    for stale in dest.glob("*.blood"):
        if stale.name != "package.blood" and not (root / "fetch" / stale.name).exists():
            stale.unlink()
    for path in (root / "fetch").iterdir():
        if path.suffix in (".blood", ".c", ".h"):
            put(dest / path.name, path.read_bytes())
            if path.suffix == ".c":
                units.append(path.name)
    manifest = f'''Package {{
    name: "fetch"
    caps: []
    test_caps: [.Clock, .Env, .Fs, .Net]
    deps: [
        Dep {{ name: "http1", caps: [], allow_ffi: true }}
        Dep {{ name: "state", caps: [], allow_ffi: true }}
    ]
    ffi: Ffi {{
        symbols: ["lando_fetch_*"]
        common: Link {{
            c_sources: {json.dumps(units)}
            include_dirs: {json.dumps(INCLUDES)}
        }}
        windows: Link {{ libs: ["bcrypt", "ws2_32"] }}
    }}
}}
'''
    put(dest / "package.blood", manifest.encode())


if __name__ == "__main__":
    stage(Path(__file__).resolve().parents[1])
