"""Compile a handler in an isolated workspace and exercise the production router."""
import json
import shutil
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
    workspace = Path(tmp) / "native"
    workspace.mkdir()
    shutil.copy(ROOT.parent / ".bun-version", tmp)
    for file in ["catalog.json", "configure.py", "package.lock"]:
        shutil.copy(ROOT / file, workspace)
    for package in ["cli", "support", "ui", "discovery", "config"]:
        shutil.copytree(ROOT / package, workspace / package)

    fixture = workspace / "fixture"
    fixture.mkdir()
    (fixture / "package.blood").write_text('Package { name: "fixture", caps: [], deps: [Dep { name: "support", caps: [] }] }')
    (fixture / "run.blood").write_text('''namespace fixture

pub fn run(args: Vec<str>) -> support.Response {
    support.Response { text: std.json.encode(args), status: 13 }
}
''')
    # Grant only this temporary consumer access to the test handler.
    (workspace / "workspace.blood").write_text(
        'Workspace { toolchain: "0.0.26", members: ["cli", "support", "ui", ".local/discovery", ".local/config", "fixture"] }')
    package = workspace / "cli/package.blood"
    package.write_text(package.read_text().replace(
        "deps: [", 'deps: [Dep { name: "fixture", caps: [] }'))
    configure = ["python3", "-c", "from configure import write_routes; write_routes(('fixture',))"]
    commands = fixture / "commands.txt"
    commands.write_text("app:start")
    subprocess.run(["python3", "configure.py"], cwd=workspace, check=True)
    discovery = workspace / ".local/discovery"
    if (discovery / "package.blood").read_bytes() != (workspace / "discovery/package.blood").read_bytes():
        raise SystemExit("Discovery staging changed its dependency")

    def reject_stage(reason):
        result = subprocess.run(["python3", "configure.py"], cwd=workspace, capture_output=True)
        if result.returncode == 0 or reason not in result.stderr:
            raise SystemExit(f"Expected staging refusal: {reason!r}")

    lock = workspace / "package.lock"
    lock.write_text("Lock { deps: [] }")
    reject_stage(b"Review config toolchain and dependency lock")
    shutil.copy(ROOT / "package.lock", lock)
    extra = workspace / ".local/config/unexpected.blood"
    extra.write_text("namespace config")
    reject_stage(b"Unexpected config staging entry")
    extra.unlink()
    staged = workspace / ".local/config/main.blood"
    staged.unlink()
    staged.symlink_to(workspace / "config/main.blood")
    reject_stage(b"Unexpected config staging entry")
    staged.unlink()
    subprocess.run(["python3", "configure.py"], cwd=workspace, check=True)
    if staged.read_bytes() != (workspace / "config/main.blood").read_bytes():
        raise SystemExit("Config source was not staged verbatim")
    if "fixture.run" in (workspace / "cli/routes.blood").read_text():
        raise SystemExit("Unreviewed package registered itself")
    for invalid in ["start", "version", "meta:completion", "__internal:complete", "experimental:config:fold", "app:start\napp:start", 'bad"token']:
        commands.write_text(invalid)
        check = subprocess.run(configure, cwd=workspace, capture_output=True)
        if check.returncode == 0 or b"Invalid or duplicate" not in check.stderr:
            raise SystemExit(f"Expected registration refusal for {invalid!r}")
    commands.write_text("app:start\n__internal:fixture\n")
    subprocess.run(configure, cwd=workspace, check=True)
    subprocess.run([ROOT / ".local/blood/blood", "--frozen", "build", "lando.main",
                    "--release", "-o", "lando"], cwd=workspace, check=True)
    late = subprocess.run([workspace / "lando", "-j", "__internal:fixture"], env={}, cwd=tmp, capture_output=True)
    if late.returncode != 2 or b"UnknownCommandError" not in late.stdout:
        raise SystemExit("Internal handler reached outside argv[0]")
    for args in [["app:start"], ["--color", "never", "start", "--", "--help"],
                 ["__internal:fixture", "--format=bad", "--version"]]:
        result = subprocess.run([workspace / "lando", *args], env={}, cwd=tmp, capture_output=True)
        if result.returncode != 13 or result.stderr or json.loads(result.stdout) != args:
            raise SystemExit(f"Handler dispatch failed: {result!r}")
print("Command registration and raw argv routing passed")
