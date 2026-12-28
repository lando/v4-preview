"""Single launch boundary for synthetic template comparisons on Linux."""
from pathlib import Path
import subprocess
import tempfile

ROOTS = {
    "HOME": "home",
    "TMPDIR": "tmp",
    "XDG_CONFIG_HOME": "config",
    "XDG_CACHE_HOME": "cache",
    "XDG_DATA_HOME": "data",
    "LANDO_USER_CONF_ROOT": "config/lando",
    "LANDO_USER_CACHE_ROOT": "cache/lando",
    "LANDO_USER_DATA_ROOT": "data/lando",
    "LANDO_SYSTEM_PLUGIN_ROOT": "system",
}
POLICY = {
    "PATH": "/usr/bin:/bin",
    "LANDO_PROVIDER": "disabled",
    "LANDO_CONFIG__TELEMETRY__ENABLED": "false",
}


def prepare(base):
    env = POLICY.copy()
    for key, name in ROOTS.items():
        path = base / name
        path.mkdir(mode=0o700)
        env[key] = str(path)
    return env


class Fixture(tempfile.TemporaryDirectory):
    def __init__(self):
        super().__init__(dir="/tmp", prefix="lando-template-")
        self.root = Path(self.name)

    def run(self, cli, work, args, payload=b"", *, timeout=45):
        if not Path(cli).is_absolute() or not work.is_dir() or work.resolve() != work or work.parent != self.root:
            raise ValueError("Expected an absolute executable and a direct fixture directory")
        with tempfile.TemporaryDirectory(dir=self.root) as directory:
            base = Path(directory)
            env = prepare(base)
            # Never let a failed setup pass env=None (inheritance) or fall back
            # to platform roots. Only launch with a complete, fresh allowlist.
            if not isinstance(env, dict) or env.keys() != POLICY.keys() | ROOTS.keys():
                raise ValueError("Incomplete fixture environment")
            if any(env[key] != value for key, value in POLICY.items()):
                raise ValueError("Invalid fixture policy")
            for key, name in ROOTS.items():
                path = base / name
                if env[key] != str(path) or not path.is_dir() or path.resolve() != path:
                    raise ValueError("Missing or redirected fixture root")
            return subprocess.run([cli, *args], cwd=work, env=env, input=payload,
                                  capture_output=True, timeout=timeout)
