"""Exercise the opt-in host with real process environments constructed from scratch."""
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

host, reference = [Path(arg).resolve() for arg in sys.argv[1:]]
refresh = ["refresh-static"]
query = ["__internal:complete", "1", "bash", "2", "lando", "exec", ""]
missing = (0, b"lando-completion 1 files\n", b"")
success = (0, b"", b"")
refused = (1, b"", b"")


def run(binary, args, settings):
    result = subprocess.run([binary, *args], env=settings, cwd=nested, timeout=15, capture_output=True)
    return result.returncode, result.stdout, result.stderr


def snapshot():
    return {p: (p.stat().st_mtime_ns, p.read_bytes()) for p in cache.rglob("commands.v1.json")}


with TemporaryDirectory(prefix="native host ") as tmp:
    root = Path(tmp)
    app = root / "project with spaces"
    nested = app / "child"
    nested.mkdir(parents=True)
    (root / ".lando.stop").touch()
    cache = root / "cache"
    plugins = root / "system plugins"
    env = {
        "HOME": str(root / "home"), "PATH": "/usr/bin:/bin",
        "LANDO_USER_CONF_ROOT": str(root / "conf"), "LANDO_USER_CACHE_ROOT": str(cache),
        "LANDO_USER_DATA_ROOT": str(root / "data"), "LANDO_SYSTEM_PLUGIN_ROOT": str(plugins),
    }
    source = app / ".lando.yml"
    original = """name: static-demo
services:
  appserver: {type: "php:8.4"}
  cloud: {type: localstack}
  cache: {type: memcached}
  inbox: {type: mailpit}
tooling:
  probe:
    service: ":host"
    cmd: touch SHOULD_NEVER_EXIST
    description: Probe task
"""
    source.write_text(original)
    assert run(host, query, env) == missing
    assert run(host, refresh, env) == success
    files = snapshot()
    assert len(files) == 2
    assert all(b"SHOULD_NEVER_EXIST" not in data for _, data in files.values())
    status, output, _ = run(reference, ["app:cache:refresh", "--format=json"], env)
    assert status == 0 and json.loads(output)["ok"]
    for words in [[""], ["app:comp"], ["aws"], ["prob"], ["logs", "--service="],
                  ["exec", ""], ["composer", "--"], ["awslocal", "--"]]:
        args = ["__internal:complete", "1", "bash", str(len(words)), "lando", *words]
        assert run(host, args, env) == run(reference, args, env)
    fresh = run(host, query, env)
    assert fresh == (0, b"lando-completion 1 files\nappserver\ncache\ncloud\ninbox\n", b"")
    # A long value containing '=' and a fake override cannot change the key set.
    dummy = {"DUMMY_PRIVATE": "dummy\nLANDO_UNKNOWN=" + ("a" * 70000)}
    assert run(host, refresh, env | dummy) == success
    files = snapshot()
    assert len(files) == 2
    assert all(b"DUMMY_PRIVATE" not in data and b"LANDO_UNKNOWN" not in data for _, data in files.values())
    assert run(host, query, env | dummy) == fresh
    alias = "LANDO_CONFIG__SYSTEM_PLUGIN_ROOT"
    same = env | {alias: str(plugins)}
    assert run(host, query, same) == fresh
    del same["LANDO_SYSTEM_PLUGIN_ROOT"]
    assert run(host, query, same) == fresh
    assert run(host, query, same | {alias: str(root / "alternate")}) == missing
    denied = [
        {"HOME": ""}, {"LANDO_USER_CACHE_ROOT": str(root / "dir/../cache")},
        {"LANDO_SYSTEM_PLUGIN_ROOT": str(root / "bad\npath")},
        {"LANDO_USER_CACHE_ROOT": "relative"}, {"LANDO_USER_CONF_ROOT": "relative"},
        {"LANDO_USER_DATA_ROOT": "relative"},
        {"LANDO_UNKNOWN": ""}, {"LANDO_UNKNOWN": "dummy"}, {alias: str(root / "conflict")},
        {"LANDO_SYSTEM_PLUGIN_ROOT": "relative"}, {"LANDO_SYSTEM_PLUGIN_ROOT": "  "},
        {"LANDO_CONFIG__USER_CACHE_ROOT": str(root / "other")},
        {"DUMMY\nBAD": "fixture"}, {"DUMMY_" + "A" * 65536: "fixture"},
        {b"DUMMY_\xff": b"fixture"}, {"LANDO_SYSTEM_PLUGIN_ROOT": b"/invalid-\xff"},
    ]
    for extra in denied:
        assert run(host, refresh, env | extra) == refused
        assert run(host, query, env | extra) == missing
    no_home = {"PATH": env["PATH"], "LANDO_SYSTEM_PLUGIN_ROOT": str(plugins)}
    assert run(host, refresh, no_home) == refused
    assert run(host, query, no_home) == missing
    assert not list(nested.iterdir())
    # No environment means no host proof, even with a valid Landofile.
    assert run(host, refresh, {}) == refused
    assert run(host, query, {}) == missing
    assert run(host, ["--complete", "refresh-static"], env) == (2, b"", b"")
    assert snapshot() == files
    (plugins / "plugins").mkdir(parents=True)
    assert run(host, refresh, env) == refused
    assert run(host, query, env) == missing
    (plugins / "plugins").rmdir()
    assert run(host, query, env) == fresh
    source.write_text(original + "# changed\n")
    assert run(host, query, env) == missing
    for extra in ["recipe: toolbox", "includes: []", "lando: '^4'"]:
        source.write_text(original + extra + "\n")
        assert run(host, refresh, env) == refused
        assert run(host, query, env) == missing
    assert snapshot() == files
    assert not list(root.rglob("SHOULD_NEVER_EXIST"))
    print(f"8 exact host replies, {len(denied)+1} invalid scopes, missing proof, stale and refused refresh checks passed")
