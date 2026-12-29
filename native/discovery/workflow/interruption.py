"""Interrupt the real second save in a private non-root Linux fixture."""
import hashlib
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
from tempfile import TemporaryDirectory

from check import HERE, environment, snapshot
from cases import APP


def exercise(work, reference):
    receipt = reference.with_name("lando.source-digest").read_text().splitlines()
    assert receipt[0] == "5bf683e5abd7255b3ddf99f22a9fb049af075d9f2c1d6ae1a9d5df525af47d88"
    with reference.open("rb") as f:
        assert hashlib.file_digest(f, "sha256").hexdigest() == receipt[1]
    env = environment(work)
    app = work / "synthetic app"
    app.mkdir()
    (work / ".lando.stop").touch()
    source = app / ".lando.yml"
    source.write_bytes(APP[".lando.yml"] + b"commandAliases:\n  excludes: [uninstall]\n")
    subprocess.run([reference, "app:cache:refresh", "--format=json"], cwd=app,
                   env=env, check=True, capture_output=True, timeout=20)
    base = work / "home/cache/apps"
    key = hashlib.sha256(str(app).encode()).hexdigest()[:12]
    named, tooling = [base / f"{name}-{key}/commands.v1.json" for name in ("demo", "tooling")]
    legacy = {p.with_name("commands.bin"): p.with_name("commands.bin").read_bytes()
              for p in (named, tooling)}
    assert all(b.startswith(b"LCAC" + (26).to_bytes(8, "little")) for b in legacy.values())
    # Independent native entry. No edits or test hooks in publish or read_index.
    (work / "driver.blood").write_text(f'''namespace discovery.driver
pub fn main() -> u8 needs {{ std.sys.Env, std.sys.Fs, std.sys.Stdio }} {{
    let host = discovery.Installation {{ environment_names: [], system_plugin_root: "{work}/home/plugins", complete: true }}
    let paths = discovery.Roots {{ cache: "{work}/home/cache", data: "{work}/home/data",
        conf: "{work}/home/conf", installation: .Some(host) }}
    let version = "4.0.0-dev+48d4e9187"
    let args = std.os.args()
    if args.len() == 2 && args[0] == "plan" {{
        return discovery.transaction_probe(paths, version, args[1])
    }}
    if args == ["refresh"] {{
        let result: Option<discovery.Manifest> = try discovery.refresh_static(paths, ".", version)
        return if result.is_some() {{ 0 }} else {{ 1 }}
    }}
    discovery.complete_readonly(args, version, .Some(paths))
}}
''')
    subprocess.run([HERE.parent / "workspace.sh", "workflow", work], check=True)

    def run(*args, status=0):
        r = subprocess.run([work / "adapter", *args], cwd=app, env={}, capture_output=True, timeout=10)
        assert r.returncode == status and not r.stderr, r
        assert all(p.read_bytes() == b for p, b in legacy.items())
        return r.stdout

    def tabs(names, services, uninstall):
        before = snapshot(work)
        tab = ("__internal:complete", "1", "bash")
        assert run(*tab, "1", "lando", "lin") == b"lando-completion 1 none\n" + names
        assert run(*tab, "2", "lando", "exec", "") == b"lando-completion 1 files\n" + services
        assert (b"\nuninstall\t" in run(*tab, "1", "lando", "uninst")) == uninstall
        assert before == snapshot(work)

    def capture():
        def identity(path):
            st = path.lstat()
            return f"{st.st_dev}:{st.st_ino}"

        observed, planned = run("plan", "").decode().split()
        sample = {"observed": observed, "custody": ",".join(map(identity, (app, base, named.parent, tooling.parent)))}
        for kind, path in (("named", named), ("tooling", tooling)):
            old = path.with_name("commands.bin")
            sample[kind + "_legacy"] = identity(old) + ":" + hashlib.sha256(old.read_bytes()).hexdigest()
            sample[kind + "_dir"] = str(path.parent)
            sample[kind + "_id"] = identity(path) if path.exists() else ""
            sample[kind + "_hash"] = hashlib.sha256(path.read_bytes()).hexdigest() if path.exists() else ""
        return sample, planned

    def check_step(before, expected):
        stable = snapshot(work)
        reply = run("plan", json.dumps([before, capture()[0]]))
        assert reply == expected.encode(), (reply, expected)
        assert stable == snapshot(work)

    empty, initial = capture()
    check_step(empty, f"named {initial} refuse")
    run("refresh")
    first, _ = capture()
    assert first["named_hash"] == initial
    check_step(first, "current")
    prior = tooling.read_bytes()
    assert named.read_bytes() == prior
    tabs(b"lint\n", b"db\nweb\n", False)
    source.write_bytes(APP[".lando.yml"].replace(b"lint:", b"lintnew:"))
    check_step(first, "refuse")
    before, planned = capture()
    check_step(before, f"named {planned} refuse")
    mode = stat.S_IMODE(tooling.parent.stat().st_mode)
    try:
        tooling.parent.chmod(0o500)
        assert not os.access(tooling.parent, os.W_OK), "requires unprivileged fixture"
        run("refresh", status=1)
        updated = named.read_bytes()
        assert updated != prior and tooling.read_bytes() == prior
        assert "lintnew" in [t["name"] for t in json.loads(updated)["manifest"]["tasks"]]
    finally:
        tooling.parent.chmod(mode)
    partial, _ = capture()
    assert planned == partial["named_hash"]
    check_step(before, f"named {planned} tooling")
    check_step(partial, f"tooling {planned} refuse")
    tabs(b"", b"", True)
    run("refresh")
    assert named.read_bytes() == tooling.read_bytes() == updated
    tabs(b"lintnew\n", b"db\nweb\n", True)
    check_step(partial, f"tooling {planned} current")
    check_step(capture()[0], "current")
    named.unlink()
    missing, _ = capture()
    tabs(b"lintnew\n", b"db\nweb\n", True)
    assert not named.exists()
    run("refresh")
    assert named.read_bytes() == tooling.read_bytes() == updated
    # The old publisher also replaced untouched tooling with identical bytes.
    assert capture()[0]["tooling_id"] != missing["tooling_id"]
    check_step(missing, f"named {planned} refuse")
    check_step(capture()[0], "current")
    print("Plan matched compiler bytes, interruption, explicit retry, repair and conservative refusal controls")
    print("Second save failed after named update, 12 read-only replies, both LCAC files preserved, retry converged")


if __name__ == "__main__":
    if not __debug__ or os.geteuid() == 0:
        raise SystemExit("Requires assertions and an unprivileged user")
    with TemporaryDirectory(dir="/tmp") as tmp:
        exercise(Path(tmp), Path(sys.argv[1]).resolve(strict=True))
