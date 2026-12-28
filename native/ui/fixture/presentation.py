"""Run directly with Blood 0.0.26, Bun and UI_SDK_MODULES pointing at installed SDK dependencies."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

fixture = Path(__file__).resolve().parent
native = fixture.parents[1]
repo = native.parent


def build(stage):
    for package in ("app", "ui"):
        (stage / package).mkdir()
        for source in (native / package).glob("*.blood"):
            shutil.copyfile(source, stage / package / source.name)
    (stage / "workspace.blood").write_text(
        'Workspace { toolchain: "0.0.26", members: ["app", "ui", "cli"] }\n')
    cli = stage / "cli"
    cli.mkdir()
    (cli / "package.blood").write_text('''Package {
    name: "lando", entry: "lando.main", caps: [.Env, .Stdio],
    deps: [Dep { name: "ui", caps: [.Env, .Stdio] }, Dep { name: "app", caps: [.Stdio] }]
}
''')
    shutil.copyfile(native / "cli/arguments.blood", cli / "arguments.blood")
    shutil.copyfile(fixture / "presentation.blood.in", cli / "main.blood")
    subprocess.run(["blood", "build", "lando.main", "--offline", "--release", "-o", "proof"],
                   cwd=stage, check=True, stdin=subprocess.DEVNULL)


def reference(stage):
    modules = Path(os.environ.get("UI_SDK_MODULES", repo / "node_modules"))
    deps = stage / "node_modules"
    sdk = deps / "@lando/sdk"
    sdk.mkdir(parents=True)
    shutil.copyfile(repo / "sdk/package.json", sdk / "package.json")
    shutil.copytree(repo / "sdk/src", sdk / "src")
    for name in ("effect", "semver"):
        package = (modules / name).resolve(strict=True)
        manifest = json.loads((package / "package.json").read_bytes())
        assert manifest["name"] == name
        if name == "effect":
            assert manifest["version"] == "4.2.1"
        (deps / name).symlink_to(package)
    for source in ("tasks.ts", "presentation.ts"):
        shutil.copyfile(fixture / source, stage / source)
    return json.loads(subprocess.check_output(
        ["bun", "--no-install", "presentation.ts", repo], cwd=stage, stdin=subprocess.DEVNULL,
        env={"PATH": os.environ["PATH"], "HOME": str(stage)}, timeout=30))


def check(stage, oracle):
    def run(mode, viewport, *flags):
        args = [stage / "proof", mode, viewport, "fixture", *flags]
        p = subprocess.run(args, cwd=stage, stdin=subprocess.DEVNULL, capture_output=True, env={}, timeout=3)
        assert p.returncode == 0, p
        return p.stdout, p.stderr

    tree = oracle["tree"]
    plain = "".join(tree["plain"]).encode()
    frame = tree["frames"][-1]
    assert plain and frame
    # The first visible frame is the detail. Clear it and replay narration once.
    rows = b"".join(b"\r\x1b[2K" + row.encode() + b"\r\n" for row in frame)
    up = f"\x1b[{len(frame)}A".encode()
    clear = up + b"\r\x1b[2K\r\n" * len(frame) + up
    panel = dict(text=dict(title="Service", body=[], issue=[], issue_rows=0, filter=oracle["filter"]),
                 layout=oracle["layout"])
    wide = (json.dumps(panel, separators=(",", ":")).encode() + b"\n", rows + clear + plain)
    assert run("events", "wide") == wide
    assert run("events", "wide", "--format=table") == wide
    for viewport, flags in [("tiny", []), ("pipe", []), ("wide", ["--renderer=plain"])]:
        assert run("events", viewport, *flags) == (b"null\n", plain)

    assert run("events", "no-input") == (b"null\n", wide[1])

    # Selectors here test suppression only. The fixture never executes jq.
    controls = [
        (["--json"], "json"),
        (["--format=json"], "json"),
        (["--renderer=json"], "json"),
        (["--format=ndjson"], "ndjson"),
        (["--format=yaml"], "yaml"),
        (["--renderer=verbose"], None),
        (["--debug"], None),
        (["--format=text", "--jq=."], None),
        (["--format=text", "--json=name"], None),
    ]
    for flags, encoding in controls:
        expected = oracle["machine"][encoding] if encoding else "null"
        for mode in ("events", "control"):
            actual = run(mode, "wide", *flags)
            assert actual == (expected.encode() + b"\n", b""), (mode, flags, actual)
    print(f"Matched 6 presentation cases and {len(controls)} paired route controls")


if not __debug__:
    raise RuntimeError("Presentation comparisons require assertions")
with tempfile.TemporaryDirectory() as scratch:
    path = Path(scratch)
    build(path)
    check(path, reference(path))
