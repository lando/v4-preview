"""Opt-in comparison of a fixed reference binary with two reviewed probes."""
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

from fixture.disk import check
from fixture.build import ROOT
from test_preview import WEB

# Local compiled TypeScript CLI used for the 75f8ba63 receipt captures.
PIN = "80f3adcf66fb9a8971cd01d6fd3caa59fa92f8d86e74fddb3b38ec5e0b58b348"


def pinned_suite(stage):
    source = Path(os.environ["LANDO_TEMPLATE_REFERENCE"])
    check.require(source.is_absolute() and source.is_file() and not source.is_symlink(), "regular reference required")
    suite = stage / "suite"
    suite.mkdir()
    ref = suite / "reference"
    shutil.copyfile(source, ref)
    check.require(sha256(ref.read_bytes()).hexdigest() == PIN, "compiled reference drift")
    ref.chmod(0o500)
    shutil.copyfile(ROOT / "reference_fixture.py", suite / "reference_fixture.py")
    shutil.copyfile(Path(__file__).with_name("cases.py"), suite / "cases.py")
    return suite


def reference_suite(stage, *, dry_run_only):
    check.require(type(dry_run_only) is bool, "explicit fixture mode required")
    suite = pinned_suite(stage)
    (stage / "preview").mkdir()
    if dry_run_only:
        shutil.copyfile(Path(__file__).with_name("readonly.py"), suite / "readonly.py")
        shutil.copyfile(Path(__file__).with_name("dryrun.blood"), stage / "preview/main.blood")
        (stage / "preview/package.blood").write_text(
            'Package { name: "preview", entry: "preview.main", caps: [.Env, .Stdio] }\n')
    sources = ("plan", "response", "root") if dry_run_only else ("main", "package", "plan", "response", "root")
    for name in sources:
        filename = f"{name}.blood"
        shutil.copyfile(ROOT / "preview" / filename, stage / "preview" / filename)
    (stage / "workspace.blood").write_text('Workspace { toolchain: "0.0.26", members: ["preview"] }\n')
    with (stage / "preview/declarations.blood").open("wb") as out:
        subprocess.run([sys.executable, "-B", ROOT / "embed.py", "preview"],
                       check=True, cwd=ROOT, stdout=out, timeout=30)
    subprocess.run(["blood", "--frozen", "build", "preview.main", "--release", "-o", "suite/preview"],
                   cwd=stage, check=True, timeout=120)
    if dry_run_only:
        # Also exercise the public Stdio planner, independently of the CLI probe.
        for filename in ("main.blood", "package.blood"):
            shutil.copyfile(ROOT / "preview" / filename, stage / "preview" / filename)
        subprocess.run(["blood", "--frozen", "build", "preview.main", "--release", "-o", "suite/planner"],
                       cwd=stage, check=True, timeout=120)
    return isolated_suite(suite, "readonly" if dry_run_only else "cases", WEB.encode())


def isolated_suite(suite, entry, payload):
    check.require(entry in ("readonly", "cases", "empty"), "unknown fixture")
    python = Path("/usr/bin/python3").resolve(strict=True)
    stdlib = Path("/usr/lib") / python.name
    command = ["/usr/bin/bwrap", "--unshare-all", "--as-pid-1", "--new-session",
               "--die-with-parent", "--cap-drop", "ALL", "--clearenv",
               "--ro-bind", "/usr/lib/x86_64-linux-gnu", "/lib/x86_64-linux-gnu",
               "--ro-bind", "/usr/lib64", "/lib64",
               "--ro-bind", python, "/usr/bin/python3", "--ro-bind", stdlib, stdlib,
               "--ro-bind", suite, "/suite", "--proc", "/proc", "--dev", "/dev",
               "--size", "67108864", "--tmpfs", "/tmp", "--remount-ro", "/", "--chdir", "/suite",
               "/usr/bin/python3", "-I", "-B", "-S", f"/suite/{entry}.py"]
    result = subprocess.run(command, input=payload, env={}, stdout=subprocess.PIPE,
                            check=True, timeout=120)
    return json.loads(result.stdout)


def main():
    check.require(sys.platform == "linux" and os.uname().machine == "x86_64" and len(sys.argv) == 1,
                  "Linux x86-64 fixture only, no arguments")
    with tempfile.TemporaryDirectory(dir="/tmp") as directory:
        stage = Path(directory)
        cases = reference_suite(stage, dry_run_only=False)
        disk = stage / "disk"
        disk.mkdir()
        reports = check.isolated(check.build(disk))
        check.verify(reports)
        expected = {(row["template"], row["present"]): row["receipts"]
                    for row in reports if row["fault"] == 0}
        for case in cases:
            key = case["template"], case["present"]
            check.require(json.dumps(case["files"], sort_keys=True) == json.dumps(expected.pop(key), sort_keys=True),
                          ("disk receipt mismatch", key))
        check.require(not expected, "missing cases")
        print(f"{len(cases)} reference plans and creates matched preview and isolated disk receipts."
              f" {len(reports) - len(cases)} fault controls passed.")


if __name__ == "__main__":
    main()
