"""Measure inert SDK v1 source bytes and optionally pack a trusted API 4 workspace."""
import argparse
import hashlib
import json
from pathlib import Path

from reference_fixture import Fixture

SDK = Path(__file__).resolve().parents[1] / "sdk"

# Use the same plan and packer as scripts/build-compiled-binary.ts.
# No install, plugin loading, scaffolding or generated project execution.
PACK = """
const dir = process.argv.at(-1) + "/core/src/plugins/authoring-kit/";
const { loadWorkspaceAuthoringKit } = await import(dir + "plan-source.ts");
const { packAuthoringKit } = await import(dir + "pack.ts");
const plan = await loadWorkspaceAuthoringKit({target: "linux-x64"});
const {archive, descriptor} = await packAuthoringKit(plan);
const {files} = await plan.payload();
let payloadBytes = 0;
for (const file of files) {
  payloadBytes += file.bytes?.byteLength ?? Bun.file(file.source).size;
}
console.log(JSON.stringify({
  bun: Bun.version,
  target: plan.descriptor.target,
  kitDigest: plan.descriptor.digest,
  packages: plan.descriptor.packages.length,
  payloadFiles: files.length,
  payloadBytes,
  archiveBytes: archive.byteLength,
  descriptorBytes: descriptor.byteLength,
  embeddedBytes: archive.byteLength + descriptor.byteLength,
}));
"""


def measure_reference(workspace, bun):
    fixture = Fixture()
    with fixture:
        work = fixture.root / "pack"
        work.mkdir()
        args = ["--no-install", "-e", PACK, str(workspace.resolve(strict=True))]
        proc = fixture.run(bun.resolve(strict=True), work, args, timeout=120)
        proc.check_returncode()
        return json.loads(proc.stdout)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--reference", type=Path, help="trusted, bootstrapped reference workspace")
    parser.add_argument("--bun", type=Path, help="trusted reference Bun executable")
    args = parser.parse_args()
    if bool(args.reference) != bool(args.bun):
        parser.error("--reference and --bun are required together")
    source = (SDK / "test/greeting.json").read_bytes()
    wire = source.removesuffix(b"\n")
    package = json.loads(wire)
    literal, = [command for command in package["commands"] if command["argument"] == "none"]
    example = json.dumps({**package, "commands": [literal]}, separators=(",", ":")).encode("ascii")
    result = {"sdkV1": {
        "example": "native/sdk/test/greeting.json",
        "sourceBytes": len(source),
        "wireBytes": len(wire),
        "wireSha256": hashlib.sha256(wire).hexdigest(),
        "commands": len(package["commands"]),
        "literalOnlyWireBytes": len(example),
    }}
    if args.reference:
        result["api4"] = measure_reference(args.reference, args.bun)
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
