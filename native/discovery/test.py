"""Run against the compiled reference, never the user's configuration or cache."""
import difflib
import json
import hashlib
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

native, reference = [Path(arg).resolve() for arg in sys.argv[1:]]
count = 0
failures = 0


def run(binary, cwd, *args):
    result = subprocess.run([binary, *args], env=env, cwd=cwd, capture_output=True, timeout=15)
    return result.returncode, result.stdout, result.stderr


def compare(cwd, *args):
    global count, failures
    expected = run(reference, cwd, *args)
    snapshot = {p: p.stat().st_mtime_ns for p in root.rglob("*") if not p.is_symlink()}
    actual = run(native, cwd, *args)
    assert snapshot == {p: p.stat().st_mtime_ns for p in root.rglob("*") if not p.is_symlink()}
    count += 1
    if expected != actual:
        failures += 1
        print(cwd.name, args, expected[0], actual[0], expected[2][:180], actual[2][:180])
        print("".join(difflib.unified_diff(expected[1].decode().splitlines(True),
                                          actual[1].decode().splitlines(True), n=0))[:650])


def tab(cwd, *words, shell="bash"):
    compare(cwd, "__internal:complete", "1", shell, str(len(words)), "lando", *words)


def refresh():
    result = run(reference, app, "app:cache:refresh", "--format=json")
    assert result[0] == 0, result
    seed.write_text(json.dumps(manifest))
    assert run(native, app, "seed", seed) == (0, b"", b"")


with TemporaryDirectory(prefix="lando discovery ") as tmp:
    root = Path(tmp)
    home, app, outside = root / "home", root / "tab demo", root / "outside"
    nested = app / "sub dir"
    for directory in home, outside, nested:
        directory.mkdir(parents=True)
    (root / ".lando.stop").touch()
    env = {"HOME": str(home), "PATH": "/usr/bin:/bin", "LANDO_SYSTEM_PLUGIN_ROOT": str(home / "plugins")}
    for key in ["CONF", "CACHE", "DATA"]:
        env[f"LANDO_USER_{key}_ROOT"] = str(home / key.lower())
    seed = root / "manifest.json"
    manifest = {"name": "tab-demo", "services": ["web", "cache"],
                "tasks": [{"name": "lint", "summary": "Run lint"},
                          {"name": "npm", "summary": "Run npm inside the web service."},
                          {"name": "npx", "summary": "Run npx inside the web service."},
                          {"name": "redis-cli"}],
                "dependencies": {"files": ["package.json", ".yarnrc.yml"]}}
    source = app / ".lando.yml"
    original = """name: tab-demo
services:
  web:
    type: node:22
  cache:
    type: redis:7
tooling:
  lint:
    description: Run lint
    service: web
    cmd: echo lint
"""
    source.write_text(original)
    for shell in ["bash", "fish", "zsh", "powershell", "pwsh"]:
        compare(outside, "completion", shell)
        tab(outside, "hel", shell=shell)
    for index in ["", "0", "01", "2", "+1", "1000000"]:
        compare(outside, "__internal:complete", "1", "bash", index, "lando")
    compare(outside, "__internal:complete", "2")
    for words in ["", "app", "met", "plugin", "--", "--format=", "--renderer=p", "--verbose star",
                  "--format json star", "start --format=", "start --renderer pl", "start -- --f",
                  "db:export --", "db:export --service db --format json --", "help scr", "help db", "help ", "--unknown star",
                  "--format --", "start --format --", "app:config get services.web.", "config get outboundProxy.",
                  "app start --f", "db export --serv", "--json a,b star", "--verbose=true star", "--help star", "--version star", "global config de", "scratch st", "config get outboundP", "completion ", "x --",
                  "unknown ", "start --", "exec --service ", "logs --", "app:config get "]:
        tab(outside, *words.split(" "))
    tab(nested, "unknown", "")
    tab(nested, "li")
    (nested / ".lando.stop").touch()
    tab(nested, "unknown", "")
    for suffix in ["", ".base", ".dist", ".upstream", ".local", ".user"]:
        for ext in ["ts", "yml"]:
            marker = nested / f".lando{suffix}.{ext}"
            marker.touch()
            tab(nested, "unknown", "")
            marker.unlink()
    (nested / ".lando.stop").unlink()
    for path in ["global", "scratch/demo"]:
        excluded = home / "data" / path
        excluded.mkdir(parents=True)
        (excluded / ".lando.yml").touch()
        tab(excluded, "unknown", "")
    deep = app.joinpath(*(["d"] * 64))
    (deep / "d").mkdir(parents=True)
    tab(deep, "unknown", "")
    tab(deep / "d", "unknown", "")
    link = nested / ".lando.yml"
    (nested / ".lando.stop").touch()
    for destination in (source, outside, root / "missing"):
        link.symlink_to(destination)
        tab(nested, "unknown", "")
        link.unlink()
    (nested / ".lando.stop").unlink()
    refresh()
    named = next((home / "cache" / "apps").glob("tab-demo-*/commands.v1.json"))
    old_time = named.stat().st_mtime_ns
    assert run(native, nested, "seed", seed) == (0, b"", b"")
    assert named.stat().st_mtime_ns == old_time
    assert named.stat().st_mode & 0o777 == 0o600
    for words in ["", "li", "app:lin", "exec ", "logs --service ", "logs -s w", "ssh --service=w",
                  "exec web -- comp", "exec web --serv", "app:config get services.", "unknown ", "lint "]:
        tab(nested, *words.split(" "))
    for path in [".lando.local.yml", ".lando.lock.yml", "package.json"]:
        (app / path).write_text("{}")
        tab(app, "li")
        (app / path).unlink()
    source.write_text(original + "# changed\n")
    tab(app, "li")
    tab(app, "unknown", "")
    source.write_text(original + "commandAliases:\n  excludes: [uninstall]\n")
    manifest["aliases"] = {"excludes": ["uninstall"]}
    refresh()
    tab(app, "uninst")
    tab(app, "meta:uninst")
    source.write_text(original + "commandAliases:\n  custom:\n    uninstall: app:lint\n")
    manifest["aliases"] = {"custom": [{"name": "uninstall", "id": "app:lint"}]}
    refresh()
    tab(app, "uninst")
    tab(app, "uninstall", "--dry")
    tab(app, "meta:uninstall", "--dry")
    source.write_text(original)
    tab(app, "uninst")
    tab(app, "lint")
    index = next((home / "cache" / "apps").glob("tooling-*/commands.v1.json"))
    manifest["dependencies"]["environment"] = ["FIXTURE_SETTING"]
    seed.write_text(json.dumps(manifest))
    assert run(native, app, "seed", seed) == (0, b"", b"")
    request = ["__internal:complete", "1", "bash", "2", "lando", "exec", ""]
    fresh = (0, b"lando-completion 1 files\ncache\nweb\n", b"")
    stale = (0, b"lando-completion 1 files\n", b"")
    assert run(native, nested, *request) == fresh
    env["FIXTURE_SETTING"] = ""
    assert run(native, nested, *request) == stale
    del env["FIXTURE_SETTING"]
    assert run(native, nested, *request) == fresh
    source_ts = app / ".lando.ts"
    source_ts.touch()
    assert run(native, nested, *request) == stale
    assert run(native, nested, "seed", seed)[0] == 1
    source_ts.unlink()
    assert run(native, nested, *request) == fresh
    owner = hashlib.sha256(b"owner\0" + str(app).encode()).hexdigest()
    identity = home / "data" / "app-data-identity" / f"{owner}.json"
    identity.parent.mkdir(exist_ok=True)
    identity.write_text("{}")
    assert run(native, nested, *request) == stale
    assert run(native, nested, "seed", seed)[0] == 1
    for version in [1, 2]:
        identity.write_text(json.dumps({"version": version, "data": {"name": "old"}}))
        assert run(native, nested, *request) == stale
        assert run(native, nested, "seed", seed) == (0, b"", b"")
        assert run(native, nested, *request) == fresh
    cache = env.pop("LANDO_USER_CACHE_ROOT")
    env["XDG_CACHE_HOME"] = str(home / "xdg")
    assert run(native, nested, *request) == stale
    assert run(native, nested, "seed", seed) == (0, b"", b"")
    assert (home / "xdg" / "lando" / "apps" / index.parent.name / index.name).exists()
    assert run(native, nested, *request) == fresh
    env["LANDO_USER_CACHE_ROOT"] = cache
    env["LANDO_CONFIG__USER_CACHE_ROOT"] = str(home / "other")
    assert run(native, nested, *request) == stale
    del env["LANDO_CONFIG__USER_CACHE_ROOT"]
    for contents in [b"{}", b"\xff", b"x" * 1048577]:
        index.write_bytes(contents)
        assert run(native, app, "__internal:complete", "1", "bash", "2", "lando", "exec", "") == (
            0, b"lando-completion 1 files\n", b"")
    print(f"{count - failures}/{count} byte-exact reference comparisons, 3 native corruption checks")
    sys.exit(bool(failures))
