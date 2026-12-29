"""Qualify raw observation in a trusted packaged Linux CLI."""

import argparse
import json
import os
from pathlib import Path
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from fixtures import environment
from smoke import run


def snapshot(root):
    return {p.relative_to(root): (s.st_mode, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns)
            for p in [root, *root.rglob("*")] for s in [p.lstat()]}


def observe(binary, args, cwd, env):
    before = snapshot(cwd)
    status, stdout, stderr = run(binary, args, cwd, env)
    if snapshot(cwd) != before:
        raise SystemExit("Raw observation changed the synthetic directory")
    try:
        response = json.loads(stdout)
    except (ValueError, RecursionError):
        raise SystemExit("Raw observation returned malformed JSON") from None
    if stderr or not isinstance(response, dict):
        raise SystemExit("Expected a JSON object on stdout and empty stderr")
    return status, response


def qualify(binary, directory):
    args = ["meta:config", "--source", "raw", "--format=json"]
    with tempfile.TemporaryDirectory(dir=directory) as tmp:
        cwd = Path(tmp).resolve()
        env = environment(str(cwd))
        config = Path(env["LANDO_USER_CONF_ROOT"])
        config.mkdir()
        for name in ("LANDO_USER_DATA_ROOT", "LANDO_USER_CACHE_ROOT", "LANDO_SYSTEM_PLUGIN_ROOT"):
            Path(env[name]).mkdir()

        status, response = observe(binary, args, cwd, env)
        if status or response.get("ok") is not True or response.get("result") != {"format": "json", "raw": {}}:
            raise SystemExit("Expected empty raw config for a missing synthetic config.yml")

        (config / "config.yml").touch()
        status, response = observe(binary, args, cwd, env)
        error = response.get("error")
        if (status != 2 or response.get("ok") is not False or not isinstance(error, dict)
                or error.get("_tag") != "NativeUnsupportedError"):
            raise SystemExit("Expected NativeUnsupportedError for a present synthetic config.yml")

    print("Packaged raw observation passed missing and present synthetic config checks")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path, help="trusted packaged CLI executable")
    parser.add_argument("--tmpdir", type=Path, default=Path("/tmp"), help="parent of the private test directory")
    args = parser.parse_args()
    if sys.platform != "linux" or os.getuid() == 0 or os.getuid() != os.geteuid():
        parser.error("requires ordinary non-root Linux execution")
    qualify(args.binary.resolve(strict=True), args.tmpdir.resolve(strict=True))
