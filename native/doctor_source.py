"""Stage the Blood observation package and the shared, pinned fetch parser."""

import hashlib
import os
import re
import tarfile
from pathlib import Path

PARSER_SHA256 = "956d68fbe263eecd774aadc4e8880fdb380526f712745ab4ee1402d251a3b362"
NOTICE_SHA256 = "ebca854e0134cd256d673627c20499f42577eb74bacf08b9f25b626a73c91277"


def put(path: Path, data: bytes) -> None:
    if path.is_symlink():
        raise SystemExit(f"Refusing symlinked input {path}")
    if not path.is_file() or path.read_bytes() != data:
        path.write_bytes(data)


def stage_observation(workspace: Path, dest: Path) -> None:
    if dest.is_symlink():
        raise SystemExit(f"Refusing symlinked observation directory {dest}")
    dest.mkdir(exist_ok=True)
    for path in (workspace / "provider/lib").glob("*.blood"):
        if path.name in ("package.blood", "transport_contract.blood"):
            continue
        text = path.read_text()
        if path.name == "engine.blood":
            text = text.replace("pub extern service Transport", "pub service Transport", 1)
            text, count = re.subn(r' = "lando_provider_[a-z0-9_]+"', "", text)
            if count != 4:
                raise SystemExit("Review the observation transport interface")
        put(dest / path.name, text.encode())
    put(dest / "package.blood", b'Package { name: "provider", caps: [] }\n')


def stage_doctor(workspace: Path) -> None:
    local = workspace / ".local"
    if local.is_symlink():
        raise SystemExit("Refusing symlinked native staging directory")
    local.mkdir(exist_ok=True)
    stage_observation(workspace, local / "provider-observation")

    shared = local / "http1"
    if shared.is_symlink():
        raise SystemExit("Refusing symlinked HTTP parser staging directory")
    shared.mkdir(exist_ok=True)
    with (workspace / "vendor/llhttp-9.5.0.tar.gz").open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != PARSER_SHA256:
            raise SystemExit("Expected pinned llhttp 9.5.0 release archive")
        stream.seek(0)
        with tarfile.open(fileobj=stream, mode="r:gz") as archive:
            for member in ("include/llhttp.h", "src/api.c", "src/http.c", "src/llhttp.c", "LICENSE-MIT"):
                source = archive.extractfile(f"llhttp-release-v9.5.0/{member}")
                if source is None:
                    raise SystemExit(f"Missing pinned parser file: {member}")
                with source:
                    put(shared / Path(member).name, source.read())
    for path in (workspace / "http1").iterdir():
        put(shared / path.name, path.read_bytes())


def install_doctor_notice(workspace: Path, notices: Path) -> None:
    data = (workspace / ".local/http1/LICENSE-MIT").read_bytes()
    if hashlib.sha256(data).hexdigest() != NOTICE_SHA256:
        raise SystemExit("Invalid llhttp MIT notice")
    notices.mkdir(parents=True, exist_ok=True)
    notice = notices / "LICENSE-MIT"
    put(notice, data)
    if os.name == "posix":
        notices.chmod(0o755)
        notice.chmod(0o644)
