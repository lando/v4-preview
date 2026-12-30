"""Run the SDK registry suite through full discovery in a disposable Linux fixture."""
from hashlib import sha256
import json
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent
NATIVE = HERE.parents[1]
sys.path[:0] = [str(NATIVE / "sdk/installed"), str(HERE.parent)]
import bridge
from readonly.check import digest, encode, prebuilt, snapshot

VERSION = "4.0.0-dev+48d4e9187"


def stage(work, root):
    for name in ("config", "sdk", "discovery", "support"):
        dest = work / name
        dest.mkdir()
        for path in (NATIVE / name).glob("*.blood"):
            shutil.copy(path, dest)
    shutil.copy(NATIVE / "config/package.lock", work)
    config = work / "config/package.blood"
    config.write_text(config.read_text().replace('    toolchain: "0.0.26"\n', ''))
    (work / "workspace.blood").write_text(
        'Workspace { toolchain: "0.0.26", members: ["config", "sdk", "discovery", "support"] }')
    host = work / "discovery"
    package = host / "package.blood"
    package.write_text(package.read_text().replace("deps: [", 'deps: [Dep { name: "sdk", caps: [] }, '))
    # Use the reviewed selection and conversion verbatim, excluding the SDK's mock index and main.
    template = (bridge.HERE / "bridge.blood.in").read_bytes()
    if sha256(template).hexdigest() != "504d1e7f9e001740a1ead6366e4e21e75178b8171d8118c11eea52d770c26276":
        raise ValueError("Review SDK adapter changes before composing")
    selection, _ = template.decode().split("pub fn main()")
    commands = json.loads((NATIVE / "catalog.json").read_text())["commands"]
    occupied = {token for command in commands for token in command} | {"help"}
    (host / "selection.blood").write_text(selection +
        f'priv fn host_root() -> str {{ "{root}" }}\n'
        f'priv fn occupied() -> Vec<str> {{ {json.dumps(sorted(occupied))} }}\n')
    return host


def build(work, root):
    host = stage(work, root)
    shutil.copy(HERE / "consumer.blood", host)
    shutil.copy(HERE / "composed.blood.in", host / "composed.blood")

    (host / "driver.blood").write_text(f'''namespace discovery.driver
pub fn main() -> u8 needs {{ std.sys.Env, std.sys.Stdio, std.sys.Fs }} {{
    discovery.composed(std.os.args(), "{VERSION}")
}}
''')
    return compile_driver(work)


def compile_driver(work):
    binary = work / "complete"
    for args in (["check"], ["lint", "discovery"], ["build", "discovery.driver.main", "--release", "-o", binary]):
        subprocess.run(["blood", "--frozen", *args], cwd=work, check=True)
    return binary


def verify_scope(root, binary):
    _, app, roots = bridge._fixture(str(root))
    nested = app / "nested"
    nested.mkdir()
    sibling = root / "other app"
    sibling.mkdir()
    (sibling / ".lando.yml").write_text("name: other\n")
    (app / ".lando.yml").write_text(
        "name: demo\nservices: {web: {type: mailpit}}\ntooling: {zoomtask: {service: web, cmd: echo}}\n")
    sources = [dict(scope=s, root=str(roots[s] / "plugins"), registry="{}", packages=[])
               for s in bridge.SCOPES]

    def check(cwd, prefix, rows=b""):
        before = snapshot(root)
        result = subprocess.run([binary, "__internal:complete", "1", "bash", "1", "lando", prefix],
                                cwd=cwd, env={"HOME": str(root / "home")}, timeout=5,
                                input=bridge._wire({"sources": sources}), capture_output=True)
        if before != snapshot(root) or (result.returncode, result.stdout, result.stderr) != (
                0, b"lando-completion 1 none\n" + rows, b""):
            raise AssertionError(result)

    check(nested, "zoom")
    index = root / "cache/apps" / ("tooling-" + digest(str(app))[:12]) / "commands.v1.json"
    index.parent.mkdir(parents=True)
    index.write_text(encode(prebuilt(app, root, VERSION)))
    check(nested, "zoom", b"zoomalias\nzoomtask\n")
    sources[-1] = bridge._observation("app", roots["app"], "Run fx:dump.")
    # The new app registry invalidates the formerly bundled-only index.
    check(nested, "zoom")
    check(nested, "fx:", b"fx:dump\tRun fx:dump.\n")
    check(sibling, "fx:")
    check(root, "fx:")
    index.unlink()
    check(nested, "fx:", b"fx:dump\tRun fx:dump.\n")
    sources[-1] = bridge._observation("app", roots["app"], None)
    check(nested, "fx:")
    print("8 read-only app, cache and registry scope controls passed")


def compare(work, root, binary, reference):
    # SDK document controls run from the fixture parent. Bind those to the app
    # too, and give every native process the same sterile one-key environment.
    launcher = work / "run"
    launcher.write_text(f'''#!/bin/sh
set -eu
cd "{root}/synthetic app"
exec /usr/bin/env -i HOME="{root}/home" "{binary}" "$@"
''')
    launcher.chmod(0o700)
    bridge.compare(root, launcher, reference)


if __name__ == "__main__":
    source = Path(sys.argv[1]).resolve(strict=True)
    reference = source / "core/dist/lando"
    bridge.verify_reference(source, reference)
    with TemporaryDirectory(dir="/tmp") as tmp:
        work = Path(tmp)
        root = work / "fixture"
        root.mkdir()
        (root / ".lando.stop").touch()
        binary = build(work, root)
        verify_scope(root, binary)
        root.rename(work / "previous")
        root.mkdir()
        (root / ".lando.stop").touch()
        compare(work, root, binary, reference)
