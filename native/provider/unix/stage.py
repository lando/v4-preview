"""Stage the Docker-info-only provider package for an explicit alternate link."""
import argparse
import hashlib
from pathlib import Path
import shutil
import tarfile

HERE = Path(__file__).resolve().parent
PIN = "956d68fbe263eecd774aadc4e8880fdb380526f712745ab4ee1402d251a3b362"
MEMBERS = ("include/llhttp.h", "src/api.c", "src/http.c", "src/llhttp.c", "LICENSE-MIT")


def stage(archive, dest):
    with archive.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != PIN:
            raise SystemExit("Expected pinned llhttp 9.5.0 release archive")
        stream.seek(0)
        with tarfile.open(fileobj=stream, mode="r:gz") as release:
            dest.mkdir()
            for name in MEMBERS:
                data = release.extractfile(f"llhttp-release-v9.5.0/{name}").read()
                (dest / Path(name).name).write_bytes(data)
    for source in (HERE.parent / "lib").glob("*.blood"):
        if source.name != "package.blood":
            shutil.copyfile(source, dest / source.name)
    for source in (HERE / "info.c", HERE.parent / "windows/framing.c", HERE.parent / "windows/framing.h"):
        shutil.copyfile(source, dest / source.name)
    shutil.copyfile(HERE / "package.blood.in", dest / "package.blood")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("archive", type=Path)
    parser.add_argument("destination", type=Path)
    args = parser.parse_args()
    stage(args.archive, args.destination)
