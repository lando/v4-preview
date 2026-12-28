"""Use fresh Lando roots and a small allowlist instead of inheriting host configuration."""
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
