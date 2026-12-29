"""Stage only the pure config package into a Blood 0.0.26 workspace."""
from pathlib import Path

ROOT = Path(__file__).resolve().parent
CONFIG = ROOT.parent / "config"


def regular(path):
    if path.is_symlink() or not path.is_file():
        raise RuntimeError(f"Expected regular source file: {path}")
    return path.read_bytes()


def stage_config(directory):
    if CONFIG.is_symlink():
        raise RuntimeError("Expected a local config package")
    lock = regular(ROOT / "package.lock")
    if lock != regular(CONFIG / "package.lock"):
        raise RuntimeError("Review templates and config lock drift")
    if directory != ROOT:
        with (directory / "package.lock").open("xb") as target:
            target.write(lock)

    local = directory / ".local"
    if local.is_symlink():
        raise RuntimeError("Unexpected workspace symlink")
    local.mkdir(exist_ok=True)
    package = local / "config"
    if package.is_symlink():
        raise RuntimeError("Unexpected config symlink")
    sources = {p.name: regular(p) for p in CONFIG.glob("*.blood")}
    manifest = sources["package.blood"]
    pin = b'    toolchain: "0.0.26"\n'
    if manifest.count(pin) != 1 or b"    caps: []" not in manifest.splitlines():
        raise RuntimeError("Review config toolchain or capabilities")
    sources["package.blood"] = manifest.replace(pin, b"")  # Workspace owns the toolchain.
    package.mkdir(exist_ok=True)
    for path in package.iterdir():
        if path.name not in sources or path.is_symlink() or not path.is_file():
            raise RuntimeError(f"Unexpected staged config entry: {path}")
    for name, data in sources.items():
        path = package / name
        if path.exists():
            if regular(path) == data:
                continue
            path.unlink()
        with path.open("xb") as target:
            target.write(data)


if __name__ == "__main__":
    stage_config(ROOT)
