"""Build the local proposal host. The default build has an empty selection."""
import argparse
from pathlib import Path
import shutil
import sys
import tempfile

HERE = Path(__file__).resolve().parent
RUNTIME = HERE.parent / "runtime"
sys.path.insert(0, str(RUNTIME))
import verify as fixture
from test_proposals import check, check_disabled


def compile_host(stage, toolchain, archive=None, pin=None):
    label = "candidate" if pin is not None else "disabled"
    work = stage / label
    work.mkdir()
    root = stage / "install" / label
    notices = root / "licenses"
    notices.mkdir(parents=True)
    for name in fixture.BLOOD:
        if name != "blood":
            shutil.copy(toolchain / name, notices)
    if pin is None:
        shutil.copy(HERE / "disabled.blood.in", work / "main.blood")
        (work / "package.blood").write_text(
            'Package { name: "proof", toolchain: "0.0.26", caps: [.Stdio] }')
    else:
        if pin != fixture.MANIFEST:
            raise ValueError("Manifest outside the reviewed allowlist")
        script = (RUNTIME / "fixture.js").read_bytes()
        data = fixture.package((RUNTIME / "manifest.json").read_bytes(), script)
        (work / "data.blood").write_text(data + f'fn allowlist() -> Vec<str> {{ ["{pin}"] }}\n')
        fixture.engine(stage, archive, script, notices)
        shutil.copy(RUNTIME / "bridge.c", work)
        for name in ("main.blood", "policy.blood", "proposal.blood", "package.blood"):
            shutil.copy(HERE / name, work)
    binary = root / "propose"
    for args in (["check"], ["lint"], ["build", "proof.main", "--release", "-o", binary]):
        fixture.run(work, toolchain / "blood", "--frozen", *args)
    if pin is not None:
        fixture.run(work, toolchain / "blood", "--frozen", "test", "--release")
    return binary


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--allow-manifest", choices=[fixture.MANIFEST])
    parser.add_argument("--quickjs", type=Path)
    parser.add_argument("--source", type=Path)
    parser.add_argument("--baseline", type=Path)
    options = parser.parse_args()
    resources = (options.quickjs, options.source, options.baseline)
    if (options.allow_manifest and not all(resources)) or (not options.allow_manifest and any(resources)):
        parser.error("--allow-manifest requires --quickjs, --source and --baseline together")
    if options.out.exists() or options.out.is_symlink():
        parser.error("--out must be a new directory")
    tools = Path(shutil.which("blood")).resolve().parent
    for filename, expected in fixture.BLOOD.items():
        fixture.verify((tools / filename).read_bytes(), expected)
    with tempfile.TemporaryDirectory() as tmp:
        stage = Path(tmp)
        disabled = compile_host(stage, tools)
        check_disabled(disabled)
        selected = disabled
        if options.allow_manifest:
            sys.path.insert(0, str(HERE.parent))
            from compare_metadata import verify_reference
            verify_reference(options.source, options.baseline)
            selected = compile_host(stage, tools, options.quickjs, options.allow_manifest)
            check(options.baseline, selected)
        shutil.copytree(selected.parent, options.out)
