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
    for file in ["catalog.json", "configure.py", "doctor_source.py", "package.lock", "recipe_catalog.py", "recipe_catalog.json",
                 "recipe_defaults.py", "recipe_defaults.json", "recipe_init_manifest.json",
                 "template_catalog.py", "template_metadata.json"]:
        shutil.copy(ROOT / file, workspace)
    for package in ["cli", "support", "ops", "plan", "ui", "sdk", "discovery", "config", "planner",
                    "templates", "http1", "state", "cache", "landofile", "trust", "setup", "engineapi", "platform", "fetch",
                    "acquire", "router"]:
        shutil.copytree(ROOT / package, workspace / package,
                        ignore=shutil.ignore_patterns(".local", "dist", "__pycache__"))

    for member in ("lib", "selection", "identity", "doctorread", "unix", "windows", "runtime"):
        shutil.copytree(ROOT / "provider" / member, workspace / "provider" / member)

    shutil.copytree(ROOT / "vendor", workspace / "vendor")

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
        'Workspace { toolchain: "0.0.26", members: ["cli", "support", "ops", "plan", "ui", "sdk", ".local/discovery", ".local/config", ".local/configcli", ".local/planner", ".local/provider", ".local/http1", ".local/selection", ".local/identity", ".local/doctorread", ".local/templates", "fixture", "state", "cache", "landofile", "trust", ".local/fetch", "acquire", "setup", "engineapi", "platform", "provider/runtime", "router/socket-proxy"] }')
    package = workspace / "cli/package.blood"
    package.write_text(package.read_text().replace(
        "deps: [", 'deps: [Dep { name: "fixture", caps: [] }'))
    configure = ["python3", "-c", "from configure import write_routes; write_routes(('fixture',))"]
    commands = fixture / "commands.txt"
    commands.write_text("app:start")
    subprocess.run(["python3", "-I", "-B", "-X", "utf8", "configure.py"], cwd=workspace, check=True)
    discovery = workspace / ".local/discovery"
    if (discovery / "package.blood").read_bytes() != (workspace / "discovery/package.blood").read_bytes():
        raise SystemExit("Discovery staging changed its dependency")

    def reject_stage(reason):
        result = subprocess.run(["python3", "configure.py"], cwd=workspace, capture_output=True)
        if result.returncode == 0 or reason not in result.stderr:
            raise SystemExit(f"Expected staging refusal: {reason!r}")

    app = workspace / ".local/planner"
    if (app / "main.blood").exists() or (app / "package.blood").read_text() != (
            'Package {\n    name: "planner"\n    version: "0.1.0"\n    caps: []\n    deps: [Dep { name: "config", caps: [] }, Dep { name: "plan", caps: [] }]\n}\n'):
        raise SystemExit("App staging must grant no host access")
    if (app / "input.blood").read_text() != (workspace / "planner/input.blood.in").read_text():
        raise SystemExit("App must use the pure config adapter")
    manifest = workspace / "planner/package.blood"
    manifest.write_text(manifest.read_text().replace(".Stdio", ".Env"))
    reject_stage(b"Review planner inspector manifest")
    shutil.copy(ROOT / "planner/package.blood", manifest)
    for file, reason in [("recipe_catalog.json", b"Review bundled metadata"),
                         ("recipe_defaults.json", b"Review changed bundled recipe defaults")]:
        target = workspace / file
        rows = json.loads(target.read_text())
        rows[0]["id"] = "unreviewed"
        target.write_text(json.dumps(rows))
        reject_stage(reason)
        shutil.copy(ROOT / file, target)
    metadata = workspace / "template_metadata.json"
    changed = json.loads(metadata.read_text())
    changed[0]["template"]["title"] = "Unreviewed"
    metadata.write_text(json.dumps(changed))
    reject_stage(b"Review changed bundled template projection")
    shutil.copy(ROOT / metadata.name, metadata)
    lock = workspace / "package.lock"
    lock.write_text("Lock { deps: [] }")
    reject_stage(b"Review config toolchain and dependency lock")
    shutil.copy(ROOT / "package.lock", lock)
    extra = workspace / ".local/config/unexpected.blood"
    extra.write_text("namespace config")
    reject_stage(b"Unexpected config staging entry")
    extra.unlink()
    for member, source in [("config", "config/main.blood"), ("configcli", "config/configcli/main.blood")]:
        staged = workspace / ".local" / member / "main.blood"
        staged.unlink()
        staged.symlink_to(workspace / source)
        reject_stage(f"Unexpected {member} staging entry".encode())
        staged.unlink()
        subprocess.run(["python3", "configure.py"], cwd=workspace, check=True)
        if staged.read_bytes() != (workspace / source).read_bytes():
            raise SystemExit(f"{member} source was not staged verbatim")
    if "fixture.run" in (workspace / "cli/routes.blood").read_text():
        raise SystemExit("Unreviewed package registered itself")
    for invalid in ["db:reset", "schedule:run", "start", "version", "meta:completion", "__internal:complete", "experimental:config:fold",
                    "app:config", "app:config:validate", "app:config:lint", "meta:recipes:list", "meta:recipes:describe",
                    "meta:templates:describe", "app:start\napp:start", 'bad"token']:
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
