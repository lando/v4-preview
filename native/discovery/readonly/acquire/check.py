"""Build the isolated reader with the existing CLI stamp and no publication entry."""
from pathlib import Path
import os
import shlex
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent
DISC = HERE.parents[1]
sys.path[:0] = [str(DISC.parent / "acceptance"), str(DISC)]
from cases import APP, slice_cases
from gate import environment, snapshot
from readonly.check import digest, encode

VERSION = "4.0.0-dev+48d4e9187"


def build(work):
    host = work / "discovery"
    for name in ["discovery", "config"]:
        (work / name).mkdir()
        for path in (DISC.parent / name).glob("*.blood"):
            shutil.copy(path, work / name)
    config = work / "config/package.blood"
    config.write_text(config.read_text().replace('    toolchain: "0.0.26"\n', ''))
    shutil.copy(DISC.parent / "config/package.lock", work)
    (work / "workspace.blood").write_text(
        'Workspace { toolchain: "0.0.26", members: ["discovery", "config"] }')
    for path in [HERE / "lookup.c", HERE / "read.blood", DISC / "workflow/transaction.blood",
                 DISC / "installed/handles/observe.c", DISC / "installed/handles/observe.h",
                 DISC.parent / "cli/names.c"]:
        shutil.copy(path, host)
    manifest = host / "package.blood"
    manifest.write_text(manifest.read_text().rstrip().removesuffix("}") +
        '    ffi: Ffi { symbols: ["lando_environment_names_v1", "lando_directory", "lando_tooling"], '
        'common: Link { c_sources: ["lookup.c", "names.c"] } }\n}\n')
    stamp = (DISC.parent / "cli/stamp.blood").read_text()
    assert f'fn version() -> str {{ "{VERSION}" }}' in stamp
    (host / "stamp.blood").write_text(stamp.replace("namespace lando", "namespace discovery.driver"))
    (host / "driver.blood").write_text("""namespace discovery.driver
pub fn main() -> u8 needs { std.sys.Env, std.sys.Stdio, std.sys.Fs } {
    provide { discovery.Startup } { discovery.invocation_completion(std.os.args(), version()) }
}
""")
    for flag in ([], ["-DLANDO_NO_HANDLES"]):
        subprocess.run(["cc", "-std=c11", "-Wall", "-Wextra", "-Werror", *flag,
                        "-fsyntax-only", "lookup.c"], cwd=host, check=True)
    binary = work / "reader"
    for args in (["check"], ["lint", "discovery"], ["build", "discovery.driver.main", "--release", "-o", binary]):
        subprocess.run(["blood", "--frozen", *args], cwd=work, check=True)
    return binary


def fixture_record(app, env, cache, task="lint"):
    # Independent static-3 encoding. No native refresh, CLI publication,
    # source tree cache, module import or Bun projection prepares the input.
    deps = dict(files=[".lando/scripts", ".lando/plugins", "package.json", ".yarnrc.yml"],
                environment=[], profile="static-3")
    state = [str(app), str(cache), env["LANDO_USER_DATA_ROOT"], encode(deps),
             env["LANDO_USER_CONF_ROOT"], env["LANDO_SYSTEM_PLUGIN_ROOT"] + "/plugins"]
    source = app / ".lando.yml"
    state += ["-"] * 6 + [f"{source.stat().st_mtime_ns}:{digest(source.read_text())}"] + ["-"] * 11
    observed = digest(encode(state))

    def entry(name, summary="", tail="all"):
        target = dict(inputs=[], formats=["text", "json", "yaml"], services=True, more=True,
                      document="", tail=tail, positional=False, owned=[])
        return dict(name=name, summary=summary, ready=True, target=target)

    tasks = [entry(task, tail="none"), entry("npm", "Run npm inside the web service."),
             entry("npx", "Run npx inside the web service."),
             entry("psql", "Open the PostgreSQL client for this service.")]
    aliases = dict(enabled=True, excludes=[], custom=[])
    manifest = dict(name="demo", services=["db", "web"], tasks=tasks, aliases=aliases, dependencies=deps)
    proof = digest(VERSION + "\0" + observed + "\0" + encode(manifest))
    return encode(dict(version=VERSION, root=str(app), observed=observed, proof=proof, manifest=manifest)).encode()


def seed(path, data, mode=0o600):
    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    with os.fdopen(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, mode), "wb") as stream:
        stream.write(data)


def query(binary, root, cwd, env, command, expected):
    before = snapshot(root)
    reply = subprocess.run([binary, *shlex.split(command)], cwd=cwd, env=env, input=b"",
                           capture_output=True, timeout=8)
    assert before == snapshot(root)
    assert (reply.returncode, reply.stdout, reply.stderr) == (0, expected, b""), (reply, expected)


def exercise(work, binary):
    cases = [c for c in slice_cases({"templates": []}) if c.name.startswith("cache/") and len(c.index_tasks) == 1]
    total = 0
    for case in cases:
        root = work / case.name
        root.mkdir(parents=True)
        env = environment(root)
        (root / ".lando.stop").touch()
        app = root / "synthetic app"
        cwd = app / "nested" if case.nested else app
        cwd.mkdir(parents=True)
        (app / ".lando.yml").write_bytes(APP[".lando.yml"])
        cache = Path(env["LANDO_USER_CACHE_ROOT"])
        bucket = Path("apps") / ("tooling-" + digest(str(app))[:12]) / "commands.v1.json"
        for i, (command, _) in enumerate(case.steps):
            if i in case.index_tasks:
                seed(cache / bucket, fixture_record(app, env, cache))
                continue
            if i in case.edits:
                path, data = case.edits[i]
                (app / path).write_bytes(data)
            if i == case.corrupt_before:
                (cache / bucket).write_bytes(b"{}")
            query(binary, root, cwd, env, command, case.replies[i])
            total += 1
    assert len(cases) == 6 and total == 24
    print("24 exact Tab replies in six cases, six refresh steps excluded")


def controls(work, binary):
    root = work / "ordinary invocation"
    root.mkdir()
    (root / ".lando.stop").touch()
    env = environment(root)
    app = root / "different project"
    app.mkdir()
    source = app / ".lando.yml"
    source.write_bytes(APP[".lando.yml"])
    home = Path(env["HOME"])
    leaf = Path("apps") / ("tooling-" + digest(str(app))[:12]) / "commands.v1.json"
    empty = b"lando-completion 1 none\n"

    def probe(settings, hit=False, cwd=app):
        query(binary, root, cwd, settings, "__internal:complete 1 bash 1 lando lin",
              empty + (b"lint\n" if hit else b""))

    # Root resolution must work with no LANDO_USER_CACHE_ROOT override.
    base = {k: v for k, v in env.items() if k != "LANDO_USER_CACHE_ROOT"}
    xdg = home / "xdg cache"
    for cache, settings in [(home / ".cache/lando", base), (xdg / "lando", dict(base, XDG_CACHE_HOME=str(xdg)))]:
        seed(cache / leaf, fixture_record(app, settings, cache))
        probe(settings, True)

    cache = Path(env["LANDO_USER_CACHE_ROOT"])
    path = cache / leaf
    body = fixture_record(app, env, cache)
    seed(path, body)
    probe(env, True)
    probe(dict(env, LANDO_CONFIG__USER_CACHE_ROOT=str(cache)), True)
    probe(dict(env, LANDO_CONFIG__USER_CACHE_ROOT=str(xdg)))
    probe(dict(env, LANDO_UNKNOWN_PLUGIN="yes"))
    probe(dict(env, LANDO_CONFIG__TELEMETRY__ENABLED="invalid"))
    probe(dict(env, LANDO_USER_CACHE_ROOT=str(cache / ".." / "cache")))
    probe(dict(env, LANDO_USER_CACHE_ROOT="relative"))
    other = root / "second project"
    other.mkdir()
    (other / ".lando.yml").write_bytes(source.read_bytes())
    probe(env, cwd=other)
    for key in ("LANDO_USER_CONF_ROOT", "LANDO_USER_DATA_ROOT", "LANDO_SYSTEM_PLUGIN_ROOT"):
        directory = Path(env[key])
        directory.mkdir()
        probe(env)
        directory.rmdir()

    link = home / "redirect"
    link.symlink_to(cache)
    probe(dict(env, LANDO_USER_CACHE_ROOT=str(link)))
    moved = cache / "held"
    path.parent.rename(moved)
    path.parent.symlink_to(moved)
    probe(env)
    path.parent.unlink()
    moved.rename(path.parent)
    saved = path.with_suffix(".saved")
    path.rename(saved)
    path.symlink_to(saved)
    probe(env)
    path.unlink()
    os.link(saved, path)
    probe(env)
    path.unlink()
    os.mkfifo(path)
    probe(env)
    path.unlink()
    for data in (b"x" * 1048577, body[:-1], body + b" ", b"\xff",
                 fixture_record(app, env, cache, task="lintforged")):
        seed(path, data)
        probe(env)
        path.unlink()
    # Only select modes at creation. Require exact 0600 even under private umask.
    seed(path, body, 0o400)
    probe(env)
    path.unlink()
    seed(path, body, 0o644)
    if path.stat().st_mode & 0o077:
        probe(env)
    else:
        print("Skipped broad-mode check under restrictive umask")
    path.unlink()
    saved.rename(path)
    probe(env, True)
    before = snapshot(root)
    assert subprocess.run([binary, "app:cache:refresh", "--format=json"], cwd=app, env=env,
                          capture_output=True, timeout=5).returncode == 2
    assert snapshot(root) == before
    print("Root selection, alias conflict, installation, forged proof, symlink, hardlink, FIFO and bounds passed")


if __name__ == "__main__":
    if not __debug__ or os.getuid() == 0 or sys.platform != "linux":
        raise SystemExit("Requires non-root Linux and assertions")
    with TemporaryDirectory(dir="/tmp") as tmp:
        work = Path(tmp)
        binary = build(work)
        exercise(work, binary)
        controls(work, binary)
