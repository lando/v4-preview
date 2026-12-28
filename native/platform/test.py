"""Build a disposable consumer and compare its native output to the path reference."""

import argparse
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

from toolchain import HERE, TRIPLES, VERSION, build, compiler, compiler_env, host, payload


def cross_objects(exe, workspace, target):
    triple = TRIPLES[target]
    ir = workspace / target
    subprocess.run(
        [exe, "--frozen", "build", "platform_probe.main", "--offline", "--target", triple,
         "--emit", "ir", "-o", ir], cwd=workspace, check=True, env=compiler_env(),
    )
    shards = sorted(ir.glob("*.ll"))
    marker = f'target triple = "{triple}"'.encode("ascii")
    if not shards or any(marker not in p.read_bytes() for p in shards):
        raise SystemExit(f"Unexpected or missing IR for {target}")
    flags = ["-mmacosx-version-min=15.0"] if target.startswith("darwin") else []
    subprocess.run(
        ["clang", "-c", "-Wno-override-module", "--target=" + triple, *flags, *shards],
        cwd=ir, check=True,
    )
    print(f"{target}  {len(shards)} object files only, no link or execution", flush=True)


def arm_smoke(workspace, cc):
    qemu = shutil.which("qemu-aarch64")
    if not qemu or not os.environ.get("QEMU_LD_PREFIX"):
        raise SystemExit("ARM smoke needs qemu-aarch64 on PATH and QEMU_LD_PREFIX")
    binary = build(workspace, "platform_probe.main", "linux-arm64", workspace / "arm package", cc=cc)
    result = subprocess.run(
        [qemu, binary, "roots", "linux"], check=True, capture_output=True,
        env={"HOME": "/home/test user", "QEMU_LD_PREFIX": os.environ["QEMU_LD_PREFIX"]},
    )
    expected = (b"/home/test user/.config/lando\n/home/test user/.cache/lando\n"
                b"/home/test user/.local/share/lando\n/usr/local/share/lando\n")
    if result.stdout != expected or result.stderr:
        raise SystemExit(f"Unexpected emulated output: {result}")
    print("linux-arm64  QEMU roots smoke passed")


def sizes(files):
    return {path: size for path, (size, _) in files.items()}


def prepare_probe(workspace, source_dir=HERE):
    package = workspace / "platform"
    package.mkdir()
    for source in source_dir.glob("*.blood"):
        shutil.copyfile(source, package / source.name)
    shutil.copytree(source_dir / "probe", workspace / "probe")
    (workspace / "workspace.blood").write_text(
        f'Workspace {{ toolchain: "{VERSION}", members: ["platform", "probe"] }}\n', encoding="utf-8", newline="\n"
    )


def run_probe(binary, workspace, *, target=None):
    temp = str(workspace)
    # libuv on Windows restores missing profile variables from the Node
    # process. Give the oracle only disposable temp paths and OS boot data.
    env = {"TEMP": temp, "TMP": temp, "TMPDIR": temp}
    if os.name == "nt":
        env["SystemRoot"] = os.environ["SystemRoot"]
    node = shutil.which("node")
    if not node:
        raise SystemExit("Node 24 required for the TypeScript oracle")
    node = Path(node).resolve()
    if target:
        actual = subprocess.check_output(
            [node, "-p", "process.platform+'-'+process.arch+'-'+process.versions.node.split('.')[0]"],
            env=env, text=True, timeout=10,
        ).strip()
        if actual != target.replace("windows-", "win32-") + "-24":
            raise SystemExit("Native Node 24 required")
    subprocess.run(
        [node, "--experimental-strip-types", HERE / "probe/reference.mjs", binary, workspace],
        check=True, env=env, timeout=120,
    )


def run(cross, arm_cc, repeat):
    current = host()
    exe = compiler(HERE / ".local" / current, current)
    with tempfile.TemporaryDirectory(prefix="platform probe ") as temp:
        workspace = Path(temp).resolve()
        prepare_probe(workspace)
        binary = build(workspace, "platform_probe.main", current, workspace / "installed dir")
        run_probe(binary, workspace)
        if repeat:
            second = build(workspace, "platform_probe.main", current, workspace / "repeat dir")
            first_files, second_files = payload(binary.parent), payload(second.parent)
            if sizes(first_files) != sizes(second_files):
                raise SystemExit(f"Installed file sizes changed: {first_files} -> {second_files}")
            print("Repeated file sizes match. SHA-256 equality:", first_files == second_files)
        if cross:
            for target in TRIPLES:
                if target != current:
                    cross_objects(exe, workspace, target)
        if arm_cc:
            arm_smoke(workspace, arm_cc)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cross", action="store_true", help="Also compile foreign object files")
    parser.add_argument("--arm-cc", type=Path, help="Linux arm64 cross clang wrapper for QEMU smoke")
    parser.add_argument("--repeat", action="store_true", help="Compare two staged builds file by file")
    parser.add_argument("--product", action="store_true", help="Also build and smoke tracked HEAD in isolation")
    args = parser.parse_args()
    run(args.cross, args.arm_cc, args.repeat)
    if args.product:
        import product
        product.run()
