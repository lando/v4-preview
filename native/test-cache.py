"""Prove native writes LCAC commands.bin and refuses stale or corrupt indexes."""
import argparse
import hashlib
import json
import subprocess
import tempfile
import time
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


def decoded_index(path: Path):
    """Use the reference runtime's deserializer, not the writer's decoder."""
    return json.loads(subprocess.check_output([
        "bun", "-e",
        'import { deserialize } from "node:v8"; import { readFileSync } from "node:fs";'
        'console.log(JSON.stringify(deserialize(readFileSync(process.argv[1]).subarray(12))));',
        str(path),
    ]))


def checked_index(path: Path, source: Path, began: int, ended: int, mode: int):
    """Verify time fields before comparing the rest of the decoded payload."""
    if path.stat().st_mode & 0o777 != mode:
        raise SystemExit(f"unexpected mode for {path}")
    payload = decoded_index(path)
    generated = payload.pop("generatedAtMs")
    if type(generated) is not int or not began <= generated <= ended:
        raise SystemExit(f"invalid cache generation timestamp: {generated!r}")
    stat = source.stat()
    seconds, nanos = divmod(stat.st_mtime_ns, 1_000_000_000)
    if payload["sourceMtimeMs"] != seconds * 1000.0 + nanos / 1_000_000.0:
        raise SystemExit("cache does not record the source modification time")
    if payload["sourceSize"] != stat.st_size:
        raise SystemExit("cache does not record the source byte size")
    return payload


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--baseline", type=Path)
    options = parser.parse_args()
    baseline = options.baseline.resolve(strict=True) if options.baseline else None
    binary = ROOT / "dist/lando"
    with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
        env = environment(tmp)
        app = Path(tmp, "app")
        app.mkdir()
        (app / ".lando.yml").write_bytes(APP.encode())
        began = time.time_ns() // 1_000_000
        code, out, err = run(binary, ["app:cache:refresh", "--format=json"], app, env)
        ended = time.time_ns() // 1_000_000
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

        # Each CLI treats an index from another version as stale, so only equal versions can exchange.
        exchange = bool(baseline) and run(baseline, ["version"], app, env)[1] == run(binary, ["version"], app, env)[1]
        if exchange:
            native_index = checked_index(expected, app / ".lando.yml", began, ended, 0o600)
            code, out, err = complete(baseline, app, env, ["1", "lando", "lin"])
            if code or err or not out.endswith(b"lint\n"):
                raise SystemExit(f"reference refused the native index: {code} {out!r} {err!r}")
            for path in (expected, tooling):
                path.unlink()
            began = time.time_ns() // 1_000_000
            code, out, err = run(baseline, ["app:cache:refresh", "--format=json"], app, env)
            ended = time.time_ns() // 1_000_000
            if code or not expected.is_file() or not tooling.is_file():
                raise SystemExit(f"reference refresh failed: {code} {err!r} {out!r}")
            if json.loads(out) != envelope:
                raise SystemExit(f"cache refresh envelope differs: {out!r}")
            reference_index = checked_index(expected, app / ".lando.yml", began, ended, 0o644)
            if native_index != reference_index or expected.read_bytes() != tooling.read_bytes():
                keys = sorted(k for k in native_index.keys() | reference_index.keys()
                              if native_index.get(k) != reference_index.get(k))
                raise SystemExit(f"cache index differs in fields: {keys}")
            code, out, err = complete(binary, app, env, ["1", "lando", "lin"])
            if code or err or not out.endswith(b"lint\n"):
                raise SystemExit(f"native refused the reference index: {code} {out!r} {err!r}")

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
        note = ("exact decoded comparison and bidirectional same-version freshness passed (generation time "
                "checked separately; native 0600, reference 0644)") if exchange else (
            "reference exchange skipped (needs --baseline of the same version)")
        print(f"Command cache write, corrupt and stale checks passed, {note}")

    with tempfile.TemporaryDirectory(prefix="lando-home-", dir="/tmp") as tmp:
        home = Path(tmp)
        app = home / "app"
        app.mkdir()
        (app / ".lando.yml").write_text("name: demo\nservices:\n  web: {type: 'node:22'}\n")
        (app / ".lando.local.yml").write_text("includes: [tasks.yml]\n")
        (app / "tasks.yml").write_text("tooling:\n  lint: {service: web, cmd: echo lint}\n")
        cwd = app / "nested" / "deep"
        cwd.mkdir(parents=True)
        env = {"HOME": str(home), "PATH": "/usr/bin:/bin"}
        code, out, err = run(binary, ["app:cache:refresh", "--format=json"], cwd, env)
        if code or err:
            raise SystemExit(f"HOME-only refresh failed: {code} {err!r} {out!r}")
        path = json.loads(out)["result"]["appCommandCachePath"]
        expected = home / ".cache/lando/apps" / f"demo-{fingerprint(app)}" / "commands.bin"
        if path != str(expected) or not expected.is_file():
            raise SystemExit(f"HOME-only path {path!r}")
        code, out, err = complete(binary, cwd, env, ["1", "lando", "lin"])
        if code or err or not out.endswith(b"lint\n"):
            raise SystemExit(f"HOME-only complete: {code} {out!r} {err!r}")
        code, out, err = complete(binary, cwd, env, ["1", "lando", "np"])
        if code or err or b"\nnpm\t" not in out:
            raise SystemExit(f"planner-contributed npm completion missing: {code} {out!r} {err!r}")
        (app / "tasks.yml").write_text("tooling:\n  updated: {service: web, cmd: echo updated}\n")
        code, out, err = complete(binary, cwd, env, ["1", "lando", "lin"])
        if code or err or out != b"lando-completion 1 none\n":
            raise SystemExit(f"changed include completed stale tooling: {code} {out!r} {err!r}")
        (app / ".lando.local.yml").write_text("services:\n  web: {type: 'unported-service:1'}\n")
        code, out, err = run(binary, ["app:cache:refresh", "--format=json"], cwd, env)
        error = json.loads(out)["error"]
        if code != 1 or err or error["_tag"] != "LandofileValidationError" or error["issues"][0]["path"] != ["services", "web", "type"]:
            raise SystemExit(f"an unknown service type was not a validation error: {code} {out!r} {err!r}")
        code, out, err = complete(binary, cwd, env, ["1", "lando", "ver"])
        if code or err or not out.startswith(b"lando-completion 1 none\nversion\t"):
            raise SystemExit(f"planner refusal disturbed static completion: {code} {out!r} {err!r}")
        print("HOME-only layered and included tooling, stale include and named planner refusal")


if __name__ == "__main__":
    main()
