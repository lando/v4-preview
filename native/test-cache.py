"""Prove native writes LCAC commands.bin and refuses stale or corrupt indexes."""
import hashlib
import json
import os
import subprocess
import tempfile
from pathlib import Path

from fixtures import environment
from smoke import ROOT, run

APP = """name: demo
services:
  web:
    type: node:22
  db:
    type: postgres
tooling:
  lint:
    service: web
    cmd: echo lint
"""


def fingerprint(root):
    return hashlib.sha256(str(root).encode()).hexdigest()[:12]


def complete(binary, cwd, env, words):
    return run(binary, ["__internal:complete", "1", "bash", *words], cwd, env)


def main():
    binary = ROOT / "dist/lando"
    with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
        env = environment(tmp)
        app = Path(tmp, "app")
        app.mkdir()
        (app / ".lando.yml").write_bytes(APP.encode())
        code, out, err = run(binary, ["app:cache:refresh", "--format=json"], app, env)
        if code or err:
            raise SystemExit(f"refresh failed: {code} {err!r} {out!r}")
        envelope = json.loads(out)
        result = envelope["result"]
        if result["app"] != "demo" or result["commandsCompiled"] != 4:
            raise SystemExit(f"unexpected refresh result: {result}")
        key = fingerprint(app)
        expected = Path(env["LANDO_USER_CACHE_ROOT"], "apps", f"demo-{key}", "commands.bin")
        tooling = Path(env["LANDO_USER_CACHE_ROOT"], "apps", f"tooling-{key}", "commands.bin")
        if result["appCommandCachePath"] != str(expected):
            raise SystemExit(f"path {result['appCommandCachePath']!r} != {str(expected)!r}")
        for path in (expected, tooling):
            if not path.is_file() or path.is_symlink() or path.stat().st_size > 1048576:
                raise SystemExit(f"missing index {path}")
            if path.stat().st_mode & 0o777 != 0o600:
                raise SystemExit(f"mode {path.stat().st_mode & 0o777:o} for {path}")
        if expected.read_bytes() != tooling.read_bytes():
            raise SystemExit("named and tooling indexes differ")
        magic = expected.read_bytes()[:4]
        if magic != b"LCAC":
            raise SystemExit(f"magic {magic!r}")
        code, out, err = complete(binary, app, env, ["1", "lando", "lin"])
        if code or err or not out.endswith(b"lint\n"):
            raise SystemExit(f"fresh complete: {code} {out!r} {err!r}")

        bun = os.environ.get("BUN", "bun")
        decode = subprocess.run(
            [bun, "--no-install", "-e",
             "import {readFileSync} from 'node:fs';"
             "import {decodeAppCommandIndex} from './engine/src/cache/command-index.ts';"
             f"const p=decodeAppCommandIndex(readFileSync({str(expected)!r}));"
             "if(!p) throw new Error('invalid');"
             "if(p.appName!=='demo'||p.entries.length!==4) throw new Error('shape');"],
            cwd=ROOT.parent, env={**os.environ, "BUN_CONFIG_NO_INSTALL": "1"},
            capture_output=True, timeout=20,
        )
        if decode.returncode:
            raise SystemExit(f"reference decode refused native bytes: {decode.stderr.decode()}")

        tooling.write_bytes(b"{}")
        code, out, err = complete(binary, app, env, ["1", "lando", "lin"])
        if code or err or out != b"lando-completion 1 none\n":
            raise SystemExit(f"corrupt complete: {code} {out!r} {err!r}")

        code, out, err = run(binary, ["app:cache:refresh", "--format=json"], app, env)
        if code or err:
            raise SystemExit(f"re-refresh failed: {code} {err!r}")
        (app / ".lando.yml").write_bytes(APP.replace("lint:", "lintnew:").encode())
        code, out, err = complete(binary, app, env, ["1", "lando", "lin"])
        if code or err or out != b"lando-completion 1 none\n":
            raise SystemExit(f"stale complete: {code} {out!r} {err!r}")
        print("native command cache write, reference decode, corrupt, and stale")

    with tempfile.TemporaryDirectory(prefix="lando-home-", dir="/tmp") as tmp:
        home = Path(tmp)
        app = home / "app"
        app.mkdir()
        (app / ".lando.yml").write_bytes(APP.encode())
        env = {"HOME": str(home), "PATH": "/usr/bin:/bin"}
        code, out, err = run(binary, ["app:cache:refresh", "--format=json"], app, env)
        if code or err:
            raise SystemExit(f"HOME-only refresh failed: {code} {err!r} {out!r}")
        path = json.loads(out)["result"]["appCommandCachePath"]
        expected = home / ".cache/lando/apps" / f"demo-{fingerprint(app)}" / "commands.bin"
        if path != str(expected) or not expected.is_file():
            raise SystemExit(f"HOME-only path {path!r}")
        code, out, err = complete(binary, app, env, ["1", "lando", "lin"])
        if code or err or not out.endswith(b"lint\n"):
            raise SystemExit(f"HOME-only complete: {code} {out!r} {err!r}")
        print("HOME-only default cache roots")


if __name__ == "__main__":
    main()
