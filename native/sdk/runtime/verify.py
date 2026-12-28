"""Build and measure the single reviewed JS fixture. No downloads or plugin paths."""
import argparse
import hashlib
import io
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile

import measure
import reference

HERE = Path(__file__).resolve().parent
PROTOTYPE = HERE.parents[2] / "prototypes/blood"
REV = "f0fd61a8dcbd85ab6cacd6fb48bef919c0bb6930"
ARCHIVE = "d7a3db3e6713b6a379b1a4b982d849fef71138f808c184633a2ed5d8250c2890"
MANIFEST = "8ec2523506c8f1bf7ac26e35dd57874191d1e7e2ee61fd03be4daa0a12a5a9a0"
BLOOD = {
    "blood": "f6f1c44da629d35f7fc79dfb3fe16bbc4ed8aaeaba0877659229b579e2413f40",
    "LICENSE": "b1fe69afe2f6fe0884efc8936dab69bbdf3a319b3828a965ee1304fbd6a60021",
    "UNICODE-LICENSE.txt": "e7a93b009565cfce55919a381437ac4db883e9da2126fa28b91d12732bc53d96",
    "THIRD-PARTY-NOTICES.md": "0920dac6e3c806e9d752e8ce3a78fa1b67db77ad0dd921880f85cd349963d9d5",
}


def run(root, *args):
    subprocess.run(args, cwd=root, check=True, timeout=90)


def verify(data, expected):
    if hashlib.sha256(data).hexdigest() != expected:
        raise ValueError("Unreviewed build input")


def package(wire, source):
    verify(wire, MANIFEST)
    digest = json.loads(wire)["sha256"]
    verify(source, digest)
    return (f'namespace proof\nfn wire() -> str {{ r#"{wire.decode().strip()}"# }}\n'
            f'fn digest() -> str {{ "{digest}" }}\n')


def engine(stage, archive, script, licenses):
    raw = archive.read_bytes()
    verify(raw, ARCHIVE)
    with tarfile.open(fileobj=io.BytesIO(raw), mode="r:gz") as tar:
        tar.extractall(stage, filter="data")
    src = stage / ("quickjs-" + REV)
    if (src / "LICENSE").read_bytes() != (PROTOTYPE / "plugin/QUICKJS-LICENSE").read_bytes():
        raise ValueError("QuickJS license changed")
    shutil.copy(src / "LICENSE", licenses / "QUICKJS-LICENSE")
    units = ["quickjs", "dtoa", "libregexp", "libunicode", "cutils"]
    # Source headers carry additional years beyond the top-level MIT license.
    notices = set()
    for path in [*(src / (u + ".c") for u in units), *src.glob("*.h")]:
        notices.update(re.findall(r"Copyright \(c\).*", path.read_text()))
    (licenses / "QUICKJS-COPYRIGHTS").write_text("\n".join(sorted(notices)) + "\n")
    version = (src / "VERSION").read_text().strip()
    run(src, "clang", "-Os", "-D_GNU_SOURCE", f'-DCONFIG_VERSION="{version}"',
        "-ffunction-sections", "-fdata-sections", "-c", *(u + ".c" for u in units))
    target = stage / "candidate/engine"
    target.mkdir()
    run(src, "ar", "rcs", target / "libquickjs.a", *(u + ".o" for u in units))
    shutil.copy(src / "quickjs.h", target)
    (target / "bundle.h").write_text("static const char plugin_source[] = " +
                                      json.dumps(script.decode("ascii")) + ";\n")


def build(stage, toolchain, archive):
    wire = (HERE / "manifest.json").read_bytes()
    script = (HERE / "fixture.js").read_bytes()
    data = package(wire, script)
    for changed in [(wire + b" ", script), (wire, script + b" ")]:
        try:
            package(*changed)
        except ValueError:
            continue
        raise AssertionError("Package drift accepted")
    binaries = []
    for label in ("control", "candidate"):
        work = stage / label
        licenses = stage / "install" / label / "licenses"
        licenses.mkdir(parents=True)
        for file in BLOOD:
            if file != "blood":
                shutil.copy(toolchain / file, licenses)
        work.mkdir()
        shutil.copy(HERE / "contract.blood", work)
        (work / "data.blood").write_text(data)
        if label == "candidate":
            engine(stage, archive, script, licenses)
            for name in ["engine.blood", "bridge.c", "package.blood"]:
                shutil.copy(HERE / name, work)
        else:
            (work / "package.blood").write_text(
                'Package { name: "proof", toolchain: "0.0.26", caps: [.Env, .Stdio] }')
            shutil.copy(HERE / "control.blood.in", work / "control.blood")
        binary = licenses.parent / "proof"
        for args in (["check"], ["lint"], ["test", "--release"],
                     ["build", "proof.main", "--release", "-o", binary]):
            run(work, toolchain / "blood", "--frozen", *args)
        binaries.append(binary)
    return binaries


def verify_cli(binary):
    subprocess.run(["bash", PROTOTYPE / "plugin/check.sh", binary], cwd=binary.parent,
                   env={"PATH": "/usr/bin:/bin"}, timeout=10, check=True)
    for args in [("demo:manifest", "unknown", "acme"), ("demo:manifest", "provider", "x\ny"),
                 ("demo:manifest", "provider", "a" * 33), ("demo:manifest", "provider", "X"),
                 ("demo:greet", "A" * 33), ("demo:manifest", "provider", "acme", "extra"),
                 ("4", "x"), ("--eval", "x")]:
        proc = subprocess.run([binary, *args], env={}, cwd=binary.parent, capture_output=True, timeout=2)
        if args[0] == "demo:manifest":
            expected = b"InvalidPlan: use demo:manifest VARIANT NAMESPACE\n"
        elif args[0] == "demo:greet":
            expected = b"InvalidName: use 1-32 ASCII letters\n"
        else:
            expected = b"CommandRefused: use demo:greet\n"
        if proc.returncode != 2 or proc.stdout or proc.stderr != expected:
            raise AssertionError((args, proc.returncode, proc.stdout, proc.stderr))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--quickjs", required=True, type=Path)
    parser.add_argument("--baseline", required=True, type=Path)
    parser.add_argument("--source", required=True, type=Path)
    parser.add_argument("--out", type=Path, help="Keep the verified proof in a new directory")
    opts = parser.parse_args()
    if opts.out and (opts.out.exists() or opts.out.is_symlink()):
        parser.error("--out must be a new directory")
    sys.path.insert(0, str(HERE.parent))
    from compare_metadata import verify_reference
    verify_reference(opts.source, opts.baseline)
    toolchain = Path(shutil.which("blood")).resolve().parent
    for file, digest in BLOOD.items():
        verify((toolchain / file).read_bytes(), digest)
    with tempfile.TemporaryDirectory() as temp:
        control, candidate = build(Path(temp), toolchain, opts.quickjs)
        for binary in (control, candidate):
            verify_cli(binary)
        reference.check(opts.baseline, control, candidate)
        print("Eight exact compiled plugin.yaml dry-run receipts matched")
        print(json.dumps(measure.measure(control, candidate, PROTOTYPE / "bench/measure.c"), indent=2))
        if opts.out:
            shutil.copytree(candidate.parent, opts.out)
