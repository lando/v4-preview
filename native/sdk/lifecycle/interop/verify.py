"""Compile a private workspace from local fixture inputs only."""
import argparse
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parent), str(HERE.parents[1])]
import check as lifecycle
from pack import package_source

SDK = lifecycle.SDK
RESOLVER = "3899db9a851242d9442cc336e552841d40d8ac32d3badf31ff34f223d7dbfb2e"


def stage(root):
    lifecycle.verify(shutil.which("blood"), lifecycle.BLOOD)
    lifecycle.verify(SDK / "test/greeting.json", lifecycle.GREETING)
    sdk, plugin, probe = root / "sdk", root / "resolver", root / "probe"
    for folder in (sdk, plugin, probe):
        folder.mkdir()
    for path in SDK.glob("*.blood"):
        if not path.name.endswith("_tests.blood"):
            shutil.copy(path, sdk)
    (root / "workspace.blood").write_text(
        'Workspace { toolchain: "0.0.26", members: ["sdk", "resolver", "probe"] }')
    (sdk / "package.blood").write_text(
        'Package { name: "sdk", caps: [], deps: [Dep { name: "resolver", caps: [] }] }')
    (plugin / "package.blood").write_text('Package { name: "resolver", caps: [] }')
    (probe / "package.blood").write_text(
        'Package { name: "probe", caps: [.Env, .Stdio], deps: [Dep { name: "sdk", caps: [] }] }')
    shutil.copy(HERE / "resolver.blood.in", plugin / "resolve.blood")
    lifecycle.verify(plugin / "resolve.blood", RESOLVER)
    shutil.copy(HERE / "adapter.blood.in", sdk / "adapter.blood")
    source = (HERE.parent / "main.blood.in").read_text()
    if source.count('.Name("Ada")') != 1 or source.count("try sdk.finish_command(mut session, 1, decision)") != 1:
        raise ValueError("Review lifecycle probe integration")
    source = source.replace('.Name("Ada")', '.Name("aD")').replace(
        "try sdk.finish_command(mut session, 1, decision)",
        "try finish(mut session, mode, decision)")
    (probe / "main.blood").write_text(source + """
priv fn finish(mut session: sdk.CommandSession, mode: str, decision: sdk.Decision)
    -> sdk.Completion fails { sdk.Refusal } {
    if mode == "about" { return sdk.finish_command(mut session, 1, decision)? }
    sdk.finish_prefix(mut session, 1, decision)?
}
""")


def blood(root, *args):
    subprocess.run(["blood", "--frozen", *args], cwd=root, check=True, timeout=120)


def check_boundary(root, env, expected):
    plugin = root / "resolver/resolve.blood"
    original = plugin.read_text()
    tests = root / "sdk/interop_tests.blood"
    shutil.copy(HERE / "protocol_tests.blood.in", tests)
    blood(root, "lint")
    blood(root, "test")

    # Force a version mismatch. Validation and cancellation must skip the handler.
    plugin.write_text(original.replace("Selection { api: 1,", "Selection { api: 2,"))
    shutil.copy(HERE / "fault_tests.blood.in", tests)
    blood(root, "test")
    blood(root, "build", "probe.main", "--release", "-o", "admitted")
    for mode, (status, envelope) in expected.items():
        p = subprocess.run([root / "admitted", mode], cwd=root, env=env, input=b"",
                           capture_output=True, timeout=10)
        if mode == "greet":
            if p.returncode != 1 or p.stderr or len(p.stdout.splitlines()) != 1 or b"cli-demo:greet-init" not in p.stdout:
                raise AssertionError("Incompatible reply accepted")
            continue
        if p.returncode != status or p.stderr or p.stdout.splitlines()[-1] != envelope:
            raise AssertionError(mode)
    print("1 incompatible reply rejected and 6 unaffected envelopes")

    for service in ("Env", "Process"):
        plugin.write_text(original.replace("resolve(wire: str) -> str {",
                                           f"resolve(wire: str) -> str needs {{ std.sys.{service} }} {{"))
        result = subprocess.run(["blood", "--frozen", "check"], cwd=root, text=True,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=60)
        errors = [s for s in result.stdout.splitlines() if " rejected " in s]
        if (result.returncode != 1 or len(errors) != 1 or "rejected service_wiring:" not in errors[0]
                or f"`std.sys.{service}`" not in errors[0] or "(sdk.finish_prefix)" not in errors[0]):
            raise AssertionError(result.stdout[:500])
        print(errors[0])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("source", "bun"):
        parser.add_argument(name, type=lambda p: Path(p).resolve(strict=True))
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        env = lifecycle.environment(tmp)
        stage(root)
        blood(root, "build", "probe.main", "--release", "-o", "empty")
        (root / "sdk/approved.blood").write_text(package_source(["test/greeting.json"]))
        blood(root, "build", "probe.main", "--release", "-o", "admitted")
        expected = lifecycle.reference(root, args.source, args.bun, env)
        lifecycle.check(root, expected, env)
        check_boundary(root, env, expected)


if __name__ == "__main__":
    main()
