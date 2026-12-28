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
    for package in ["cli", "support"]:
        shutil.copytree(ROOT / package, workspace / package)

    fixture = workspace / "fixture"
    fixture.mkdir()
    (fixture / "package.blood").write_text('Package { name: "fixture", caps: [.Stdio] }')
    (fixture / "run.blood").write_text('''namespace fixture

pub fn run(args: Vec<str>) -> u8 needs { std.sys.Stdio } {
    if !(try std.sys.Stdio.write_out(std.json.encode(args))).is_ok() { return 1 }
    13
}
''')
    # Grant only this temporary consumer access to the test handler.
    (workspace / "workspace.blood").write_text(
        'Workspace { toolchain: "0.0.26", members: ["cli", "support", "fixture"] }')
    package = workspace / "cli/package.blood"
    package.write_text(package.read_text().replace(
        "deps: [", 'deps: [Dep { name: "fixture", caps: [.Stdio] }'))
    configure = ["python3", "-c", "from configure import write_routes; write_routes(('fixture',))"]
    commands = fixture / "commands.txt"
    commands.write_text("app:start")
    subprocess.run(["python3", "configure.py"], cwd=workspace, check=True)
    if "fixture.run" in (workspace / "cli/routes.blood").read_text():
        raise SystemExit("Unreviewed package registered itself")
    for invalid in ["start", "version", "app:start\napp:start", 'bad"token']:
        commands.write_text(invalid)
        check = subprocess.run(configure, cwd=workspace, capture_output=True)
        if check.returncode == 0 or b"Invalid or duplicate" not in check.stderr:
            raise SystemExit(f"Expected registration refusal for {invalid!r}")
    commands.write_text("app:start\n__internal:complete\n")
    subprocess.run(configure, cwd=workspace, check=True)
    subprocess.run([ROOT / ".local/blood/blood", "--frozen", "build", "lando.main",
                    "--release", "-o", "lando"], cwd=workspace, check=True)
    late = subprocess.run([workspace / "lando", "-j", "__internal:complete"], env={}, cwd=tmp, capture_output=True)
    if late.returncode != 2 or b"UnknownCommandError" not in late.stdout:
        raise SystemExit("Internal handler reached outside argv[0]")
    for args in [["app:start"], ["--color", "never", "start", "--", "--help"],
                 ["__internal:complete", "--format=bad", "--version"]]:
        result = subprocess.run([workspace / "lando", *args], env={}, cwd=tmp, capture_output=True)
        if result.returncode != 13 or result.stderr or json.loads(result.stdout) != args:
            raise SystemExit(f"Handler dispatch failed: {result!r}")
print("Command registration and raw argv routing passed")
