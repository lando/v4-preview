"""Use fresh Lando roots and a small allowlist instead of inheriting host configuration."""
import stat
from pathlib import Path


def environment(root):
    home = Path(root, "home")
    home.mkdir()
    return {
        "HOME": str(home),
        "PATH": "/usr/bin:/bin",
        "TMPDIR": root,
        "NO_COLOR": "1",
        "LANG": "C.UTF-8",
        "LANDO_USER_CONF_ROOT": f"{root}/conf",
        "LANDO_USER_DATA_ROOT": f"{root}/data",
        "LANDO_USER_CACHE_ROOT": f"{root}/cache",
        "LANDO_SYSTEM_PLUGIN_ROOT": f"{root}/system",
        "LANDO_CONFIG__TELEMETRY__ENABLED": "0",
    }


Snapshot = dict[Path, tuple[int, int, int, int, bytes | None]]


def snapshot(root: Path) -> Snapshot:
    state = {}
    for path in [root, *root.rglob("*")]:
        info = path.lstat()
        content = path.read_bytes() if stat.S_ISREG(info.st_mode) else None
        state[path.relative_to(root)] = (info.st_ino, info.st_mode, info.st_ctime_ns, info.st_mtime_ns, content)
    return state


def only_installation_lock(before: Snapshot, after: Snapshot, data: Path) -> bool:
    """Check exact filesystem effects when admission creates its empty sentinel."""
    sentinel = data / "in-use.lck"
    directories = {path for path in sentinel.parents if path not in before}
    added = directories | {sentinel}
    if after.keys() - before.keys() != added:
        return False
    if after[sentinel][1] != stat.S_IFREG | 0o600 or after[sentinel][4] != b"":
        return False
    if any(after[path][1] != stat.S_IFDIR | 0o755 for path in directories):
        return False
    changed_parents = {path.parent for path in added}
    return all(path in after and (prior == after[path] or (
        path in changed_parents and stat.S_ISDIR(prior[1]) and prior[:2] == after[path][:2]
    )) for path, prior in before.items())
