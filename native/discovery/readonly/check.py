"""Compile a disposable consumer with the CLI's generated build stamp and no writer."""
from hashlib import sha256
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory

NATIVE = Path(__file__).resolve().parents[2]


def build(work, home, version=None):
    # Configure only a scratch copy. The real CLI entry and its routes stay unchanged.
    root = work / "native"
    root.mkdir()
    shutil.copy(NATIVE.parent / ".bun-version", work)
    for name in ["configure.py", "package.lock", "catalog.json"]:
        shutil.copy(NATIVE / name, root)
    for name in ["config", "config/configcli", "discovery", "support"]:
        (root / name).mkdir()
        for path in (NATIVE / name).glob("*.blood"):
            shutil.copy(path, root / name)
    shutil.copy(NATIVE / "config/package.lock", root / "config")
    cli = root / "cli"
    cli.mkdir()
    subprocess.run([sys.executable, "configure.py"], cwd=root,
                   env={} if version is None else {"LANDO_CORE_VERSION": version}, check=True)
    stamp = re.search(r'fn version\(\) -> str \{ "([^"]+)"', (cli / "stamp.blood").read_text())[1]
    (cli / "catalog.blood").unlink()
    (cli / "routes.blood").unlink()
    (root / "workspace.blood").write_text(
        'Workspace { toolchain: "0.0.26", members: ["cli", ".local/config", ".local/configcli", ".local/discovery", "support"] }\n')
    (cli / "package.blood").write_text('''Package {
    name: "lando"
    entry: "lando.main"
    caps: [.Fs, .Env, .Stdio]
    deps: [Dep { name: "discovery", caps: [.Fs, .Env, .Stdio] }]
}
''')
    (cli / "main.blood").write_text(f'''namespace lando
pub fn main() -> u8 needs {{ std.sys.Env, std.sys.Stdio, std.sys.Fs }} {{
    let host = discovery.Installation {{ environment_names: ["HOME"],
        system_plugin_root: "{home}/system", complete: true }}
    let roots = discovery.Roots {{ conf: "{home}/conf", data: "{home}/data", cache: "{home}/cache" }}
    discovery.complete_readonly(std.os.args(), version(), .Some(discovery.with_installation(roots, host)))
}}
''')
    exe = work / "reader"
    subprocess.run(["blood", "--frozen", "check"], cwd=root, check=True)
    subprocess.run(["blood", "--frozen", "build", "lando.main", "--release", "-o", exe], cwd=root, check=True)
    return exe, stamp


def encode(value):
    return json.dumps(value, separators=(",", ":"))


def digest(text):
    return sha256(text.encode()).hexdigest()


def prebuilt(app, home, version):
    # Independently encode the static-3 format without compiling YAML, running
    # refresh, or taking an index from an installed Lando.
    deps = dict(files=[".lando/scripts", ".lando/plugins", "package.json", ".yarnrc.yml"],
                environment=[], profile="static-3")
    state = [str(app), str(home / "cache"), str(home / "data"), encode(deps),
             str(home / "conf"), str(home / "system/plugins")]
    source = app / ".lando.yml"
    state += ["-"] * 6 + [f"{source.stat().st_mtime_ns}:{digest(source.read_text())}"] + ["-"] * 5
    state += ["-"] * (2 + len(deps["files"]))
    observed = digest(encode(state))
    target = dict(inputs=[], formats=["text", "json", "yaml"], services=True, more=True,
                  document="", tail="none", positional=False, owned=[])
    task = dict(name="zoomtask", summary="", ready=True, target=target)
    aliases = dict(enabled=True, excludes=["uninstall"], custom=[dict(name="zoomalias", id="app:zoomtask")])
    manifest = dict(name="demo", services=["web"], tasks=[task], aliases=aliases, dependencies=deps)
    proof = digest(version + "\0" + observed + "\0" + encode(manifest))
    return dict(version=version, root=str(app), observed=observed, proof=proof, manifest=manifest)


def snapshot(root):
    return {p: (p.stat().st_mtime_ns, p.stat().st_ctime_ns, p.read_bytes() if p.is_file() else None)
            for p in root.rglob("*")}


def verify(work, stamp):
    sandbox = work / "fixture"
    home = sandbox / "home"
    app = sandbox / "demo app"
    cwd = app / "nested"
    cwd.mkdir(parents=True)
    (sandbox / ".lando.stop").touch()
    source = app / ".lando.yml"
    source.write_text("name: demo\nservices: {web: {type: mailpit}}\ntooling: {zoomtask: {service: web, cmd: echo}}\n")
    exe, version = build(work, home, stamp)
    index = home / "cache/apps" / ("tooling-" + digest(str(app))[:12]) / "commands.v1.json"
    record = prebuilt(app, home, version)

    def run(*args, status=0):
        before = snapshot(sandbox)
        result = subprocess.run([exe, *args], cwd=cwd, capture_output=True, env={"HOME": str(home)}, timeout=5)
        assert before == snapshot(sandbox)
        assert result.returncode == status and not result.stderr, result
        return result.stdout

    def check(fresh=False):
        prefix = ("__internal:complete", "1", "bash")
        tasks = run(*prefix, "1", "lando", "zoom")
        assert tasks == b"lando-completion 1 none\n" + (b"zoomalias\nzoomtask\n" if fresh else b""), tasks
        services = run(*prefix, "2", "lando", "exec", "")
        assert services == b"lando-completion 1 files\n" + (b"web\n" if fresh else b""), services
        aliases = run(*prefix, "1", "lando", "uninstall")
        assert (b"\nuninstall\t" in aliases) == (not fresh), aliases

    check()
    index.parent.mkdir(parents=True)
    index.write_text(encode(record))
    check(True)
    assert run("app:cache:refresh", "--format=json", status=2) == b""
    for data in ["{}", encode(prebuilt(app, home, version + ".other")), encode(record | {"proof": ""})]:
        index.write_text(data)
        check()
    index.write_text(encode(record))
    for dependency in [app / ".lando.local.yml", app / ".lando.lock.yml", app / "package.json", home / "conf/config.yml"]:
        dependency.parent.mkdir(exist_ok=True)
        dependency.write_text("{}\n")
        check()
        dependency.unlink()
        check(True)
    source.write_text(source.read_text() + "# edited\n")
    check()
    print("Read-only completion checks passed for", version)


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Enable Python assertions")
    for stamp in [None, "4.0.0-dev+test.23"]:
        with TemporaryDirectory(dir="/tmp", prefix="lando-reader-") as temp:
            verify(Path(temp), stamp)
