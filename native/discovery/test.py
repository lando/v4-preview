"""Run against the compiled reference, never the user's configuration or cache."""
import difflib
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory

standalone, reference = [Path(arg).resolve() for arg in sys.argv[1:]]
native = Path(f"{standalone}-fixture")
count = 0
failures = 0


def observation():
    return {"names": sorted(env), "system": env["LANDO_SYSTEM_PLUGIN_ROOT"], "complete": True}


def run(binary, cwd, *args, host=None):
    if binary == native:
        args = (json.dumps(observation() if host is None else host), *args)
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


def compile_static():
    status, stdout, stderr = run(native, nested, "refresh-static")
    assert (status, stderr) == (0, b""), (status, stderr)
    return json.loads(stdout)


def refresh():
    status, stdout, stderr = run(reference, app, "app:cache:refresh", "--format=json")
    assert status == 0, (stdout, stderr)
    manifest = compile_static()
    version = run(reference, outside, "--version")[1].decode().strip()
    oracle = Path(__file__).resolve().with_name("reference.ts")
    result = run(shutil.which("bun"), app, "--define", f'__LANDO_CORE_VERSION__="{version}"', oracle, app)
    assert result[0] == 0, result
    projected = json.loads(result[1])
    for key in ["name", "aliases", "services"]:
        assert manifest[key] == projected[key], (manifest[key], projected[key])
    assert set(projected["files"]) <= set(manifest["dependencies"]["files"])
    assert len(manifest["tasks"]) == len(projected["tasks"])
    for got, expected in zip(manifest["tasks"], projected["tasks"], strict=True):
        for key in ["name", "ready", "summary"]:
            assert got[key] == expected[key], (got, expected)
        target = got["target"]
        assert target["tail"] == expected["tail"] and target["more"] == expected["more"]
        for item, wanted in zip(target["inputs"], expected["inputs"], strict=True):
            assert all(item[k] == v for k, v in wanted.items()), (item, wanted)
    return manifest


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
    compile_static()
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
    source.write_text(original + "commandAliases:\n  enabled: false\n")
    refresh()
    for prefix in ["uninst", "star", "li"]:
        tab(app, prefix)
    source.write_text(original + "commandAliases:\n  excludes: [uninstall]\n")
    refresh()
    tab(app, "uninst")
    tab(app, "meta:uninst")
    source.write_text(original + "commandAliases:\n  custom:\n    uninstall: app:lint\n")
    refresh()
    tab(app, "uninst")
    tab(app, "uninstall", "--dry")
    tab(app, "meta:uninstall", "--dry")
    source.write_text(original)
    tab(app, "uninst")
    tab(app, "lint")
    index = next((home / "cache" / "apps").glob("tooling-*/commands.v1.json"))
    compile_static()
    request = ["__internal:complete", "1", "bash", "2", "lando", "exec", ""]
    fresh = (0, b"lando-completion 1 files\ncache\nweb\n", b"")
    stale = (0, b"lando-completion 1 files\n", b"")
    assert run(native, nested, *request) == fresh
    # Only the separate fixture program accepts a synthetic host observation.
    before = (index.stat().st_mtime_ns, index.read_bytes())
    assert run(standalone, nested, "refresh-static")[0] == 1
    assert run(standalone, nested, *request) == stale
    assert run(standalone, nested, json.dumps(observation()), "refresh-static")[0] == 2
    bad_hosts = [
        {**observation(), "complete": False},
        {"system": env["LANDO_SYSTEM_PLUGIN_ROOT"], "names": sorted(env)},
        {**observation(), "system": "relative"},
        *[{**observation(), "names": [*env, extra]} for extra in
          ("HOME", "", "BAD=value", "BAD\nKEY", "LANDO_UNKNOWN_SETTING")],
    ]
    for bad in bad_hosts:
        assert run(native, nested, "refresh-static", host=bad)[0] == 1
        assert run(native, nested, *request, host=bad) == stale
    assert (index.stat().st_mtime_ns, index.read_bytes()) == before
    assert run(native, nested, *request) == fresh
    print(f"Missing observation and {len(bad_hosts)} invalid host observations refused")
    env["LANDO_CONFIG__COMMAND_ALIASES"] = ""
    assert run(native, nested, *request) == stale
    assert run(native, nested, "refresh-static")[0] == 1
    del env["LANDO_CONFIG__COMMAND_ALIASES"]
    assert run(native, nested, *request) == fresh
    source_ts = app / ".lando.ts"
    source_ts.touch()
    assert run(native, nested, *request) == stale
    assert run(native, nested, "refresh-static")[0] == 1
    source_ts.unlink()
    assert run(native, nested, *request) == fresh
    owner = hashlib.sha256(b"owner\0" + str(app).encode()).hexdigest()
    identity = home / "data" / "app-data-identity" / f"{owner}.json"
    identity.parent.mkdir(exist_ok=True)
    identity.write_text("{}")
    assert run(native, nested, *request) == stale
    assert run(native, nested, "refresh-static")[0] == 1
    for version in [1, 2]:
        identity.write_text(json.dumps({"version": version, "data": {"name": "old"}}))
        assert run(native, nested, *request) == stale
        compile_static()
        assert run(native, nested, *request) == fresh
    cache = env.pop("LANDO_USER_CACHE_ROOT")
    env["XDG_CACHE_HOME"] = str(home / "xdg")
    assert run(native, nested, *request) == stale
    compile_static()
    default_cache = home / ("Library/Caches/Lando" if sys.platform == "darwin" else "xdg/lando")
    assert (default_cache / "apps" / index.parent.name / index.name).exists()
    assert run(native, nested, *request) == fresh
    env["LANDO_USER_CACHE_ROOT"] = cache
    env["LANDO_CONFIG__USER_CACHE_ROOT"] = str(home / "other")
    assert run(native, nested, *request) == stale
    del env["LANDO_CONFIG__USER_CACHE_ROOT"]
    source.write_text("""name: tab-demo
services:
  appserver: {type: "php:8.4"}
  cloud: {type: localstack}
  cache: {type: memcached}
  inbox: {type: mailpit}
  store: {type: postgres}
""")
    refresh()
    for words in ["", "app:comp", "aws", "logs --service=", "composer --", "awslocal --", "psq", "psql --"]:
        tab(nested, *words.split(" "))
    for version in ["24", "26"]:
        source.write_text(original.replace("node:22", f"node:{version}"))
        refresh()
        tab(nested, "np")
    source.write_text("name: tab-demo\ntooling:\n  probe: {cmd: echo, service: ':host'}\n")
    refresh()
    tab(nested, "prob")
    # A real layer fold with service-contributed commands and authored inputs.
    base = app / ".lando.base.yml"
    base.write_text("""name: tab-demo
services:
  web:
    type: node:22
tooling:
  deploy:
    service: ":host"
    cmd: touch SHOULD_NEVER_EXIST
    summary: Old description
    flags:
      env:
        alias: e
        description: Select environment
        choices: [dev, prod]
      force:
        boolean: true
    args:
      target:
        choices: [web, db]
  gone: false
""")
    local = app / ".lando.local.yml"
    local.write_text("tooling:\n  deploy:\n    description: Deploy the target\n")
    source.write_text(original)
    layered = refresh()
    assert "SHOULD_NEVER_EXIST" not in json.dumps(layered)
    assert not list(root.rglob("SHOULD_NEVER_EXIST"))
    for words in ["", "deploy --", "deploy --env ", "deploy --env=p", "deploy -e dev ",
                  "deploy ", "deploy web ", "npm --", "redis-cli --", "gone ", "app:dep"]:
        tab(nested, *words.split(" "))
    local.write_text("tooling:\n  deploy:\n    description: Changed target\n")
    tab(nested, "dep")
    refresh()
    tab(nested, "dep")
    local.unlink()
    tab(nested, "dep")
    base.unlink()
    compile_static()

    def refusal():
        cache_dir = Path(env["LANDO_USER_CACHE_ROOT"])

        def snapshot():
            return {p: (p.stat().st_mtime_ns, p.read_bytes()) for p in cache_dir.rglob("commands.v1.json")}

        previous = snapshot()
        assert previous
        status, stdout, stderr = run(native, nested, "refresh-static")
        assert status == 1 and stdout == b"" and stderr, (status, stdout[:200], stderr, source.read_text()[-100:])
        assert previous == snapshot()
        assert run(native, nested, *request) == stale

    rejected = [
        "recipe: wordpress", "includes: []", "lando: '>=4'", "name: duplicate",
        "tooling:\n  lint: false", "commandAliases:\n  custom:\n    start: app:lint",
        "commandAliases:\n  custom:\n    fake: app:unknown", "x-unknown: true",
    ]
    for extra in rejected:
        source.write_text(original + extra + "\n")
        refusal()
    tasks = [
        "  start: false", "  help: false", "  npm: false", "  app: false",
        "  wrong: {cmd: echo, service: missing}", "  wrong: {cmd: echo, service: ':flag'}",
        '  "bad\\tname": false', '  bad: {cmd: echo, service: web, description: "bad\\nrow"}',
        '  bad: {cmd: echo, service: web, description: "bad\\u2028row"}',
        '  bad: {cmd: echo, service: web, description: "bad\\u0000row"}',
        '  bad: {cmd: echo, service: web, description: "${NAME}"}',
        '  bad: {cmd: echo, service: web, description: "{{ env.NAME }}"}',
        "  bad: {cmd: echo, service: web, flags: {token: {choices: [red]}}}",
        "  bad: {cmd: echo, service: web, flags: {foo: {alias: f}, force: {alias: f}}}",
        "  bad: {cmd: echo, service: web, args: {foo: {}, bar: {required: true}}}",
        "  bad: {cmd: echo, service: web, flags: {foo: {default: unsafe}}}",
        "  bad: {cmd: echo, service: web, vars: {key: {sh: touch SHOULD_NEVER_EXIST}}}",
    ]
    for task in tasks:
        source.write_text(original + task + "\n")
        refusal()
    source.write_text(original)
    compile_static()
    for custom in ["type: 'php:8.4', composer: false", "type: localstack, image: custom", "type: 'php:8.5'"]:
        source.write_text("name: tab-demo\nservices:\n  appserver: {" + custom + "}\n")
        refusal()
    source.write_text(original)
    compile_static()
    dependencies = [app / path for path in ["package.json", ".yarnrc.yml", ".lando.lock.yml",
                                            ".lando.user.ts", ".lando/plugins", ".lando/scripts"]]
    dependencies += [home / "conf/config.yml", home / "conf/global.config.yml",
                     home / "conf/config.d", home / "data/plugins", home / "plugins/plugins"]
    for dependency in dependencies:
        dependency.parent.mkdir(parents=True, exist_ok=True)
        if dependency.name in ("scripts", "plugins", "config.d"):
            dependency.mkdir()
            marker = dependency / "task.bun.sh"
            marker.write_text("touch SHOULD_NEVER_EXIST\n")
            refusal()
            marker.unlink()
            dependency.rmdir()
        else:
            dependency.write_text("{}")
            refusal()
            dependency.unlink()
        assert run(native, nested, *request) == fresh, (dependency, run(native, nested, *request), fresh)
    link = app / "package.json"
    link.symlink_to(source)
    refusal()
    link.unlink()
    assert not list(root.rglob("SHOULD_NEVER_EXIST"))
    print(f"{len(rejected)+len(tasks)+len(dependencies)+4} refusals with cache preserved")
    for contents in [b"{}", b"\xff", b"x" * 1048577]:
        index.write_bytes(contents)
        assert run(native, app, "__internal:complete", "1", "bash", "2", "lando", "exec", "") == (
            0, b"lando-completion 1 files\n", b"")
    print(f"{count - failures}/{count} byte-exact reference comparisons, 3 native corruption checks")
    sys.exit(bool(failures))
