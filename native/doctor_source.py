"""Stage the pinned Docker-info transport and verify its distribution notice."""
import hashlib
import os
from pathlib import Path
import runpy
import tempfile

NOTICE_SHA256 = "ebca854e0134cd256d673627c20499f42577eb74bacf08b9f25b626a73c91277"


def stage_doctor(workspace):
    archive = workspace / "vendor/llhttp-9.5.0.tar.gz"
    local = workspace / ".local"
    dest = local / "provider"
    if local.is_symlink() or dest.is_symlink():
        raise SystemExit("Refusing symlinked doctor staging directory")
    local.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=local) as tmp:
        stage = Path(tmp) / "provider"
        runpy.run_path(str(workspace / "provider/unix/stage.py"))["stage"](archive, stage)
        manifest = stage / "package.blood"
        link = 'common: Link { c_sources: ["info.c", "framing.c", "api.c", "http.c", "llhttp.c"] }'
        source = manifest.read_text()
        if source.count(link) != 1:
            raise SystemExit("Review doctor transport link configuration")
        shared = local / "http1"
        if shared.is_symlink():
            raise SystemExit("Refusing symlinked HTTP staging directory")
        shared.mkdir(exist_ok=True)
        sources = [stage / name for name in ("llhttp.h", "api.c", "http.c", "llhttp.c")]
        for path in [*sources, *(workspace / "http1").iterdir()]:
            target = shared / path.name
            if target.is_symlink():
                raise SystemExit(f"Refusing symlinked HTTP source {target}")
            data = path.read_bytes()
            if not target.is_file() or target.read_bytes() != data:
                target.unlink(missing_ok=True)
                target.write_bytes(data)
        manifest.write_text(source.replace("ffi: Ffi", 'deps: [Dep { name: "http1", caps: [], allow_ffi: true }]\n    ffi: Ffi').replace(
            link, 'linux: Link { c_sources: ["info.c", "framing.c"] }' +
            '\n        macos: Link { c_sources: ["doctor_transport_stub.c"] }'
            '\n        windows: Link { c_sources: ["doctor_transport_stub.c"] }'))
        (stage / "doctor_transport_stub.c").write_bytes(
            (workspace / "cli/doctor_transport_stub.c").read_bytes())
        dest.mkdir(exist_ok=True)
        for entry in dest.iterdir():
            if entry.is_symlink() or not entry.is_file() or not (stage / entry.name).is_file():
                raise SystemExit(f"Unexpected doctor staging entry {entry}")
        for entry in stage.iterdir():
            target = dest / entry.name
            data = entry.read_bytes()
            if not target.exists() or target.read_bytes() != data:
                target.unlink(missing_ok=True)
                target.write_bytes(data)


def install_doctor_notice(workspace, notices):
    data = (workspace / ".local/provider/LICENSE-MIT").read_bytes()
    if hashlib.sha256(data).hexdigest() != NOTICE_SHA256:
        raise SystemExit("Invalid llhttp MIT notice")
    notices.mkdir(parents=True, exist_ok=True)
    notice = notices / "LICENSE-MIT"
    notice.write_bytes(data)
    if os.name == "posix":
        notices.chmod(0o755)
        notice.chmod(0o644)
