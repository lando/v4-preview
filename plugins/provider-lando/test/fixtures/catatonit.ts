import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { sha256Hex } from "@lando/sdk/digest";
import { CATATONIT_MANIFEST, type CatatonitPackage } from "../../src/catatonit-provision.ts";

export const staticElf = (machine = 62, segment = 1): Uint8Array => {
  const elf = Buffer.alloc(120);
  elf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  elf.writeUInt16LE(2, 16);
  elf.writeUInt16LE(machine, 18);
  elf.writeBigUInt64LE(64n, 32);
  elf.writeUInt16LE(64, 52);
  elf.writeUInt16LE(56, 54);
  elf.writeUInt16LE(1, 56);
  elf.writeUInt32LE(segment, 64);
  return elf;
};

export const tarGz = (
  entries: ReadonlyArray<{ readonly path: string; readonly bytes: Uint8Array }>,
): Uint8Array => {
  const chunks: Uint8Array[] = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512);
    header.write(entry.path);
    header.write("0000755\0", 100);
    header.write(`${entry.bytes.length.toString(8).padStart(11, "0")}\0`, 124);
    header[156] = 48;
    header.write("ustar\0", 257);
    header.fill(32, 148, 156);
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148);
    chunks.push(header, entry.bytes, Buffer.alloc((512 - (entry.bytes.length % 512)) % 512));
  }
  chunks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(chunks));
};

export const catatonitFixture = (elf = staticElf()) => {
  const licenseBytes = new TextEncoder().encode("fixture-catatonit-license\n");
  const base = CATATONIT_MANIFEST.packages.x64;
  const pkg: CatatonitPackage = {
    ...base,
    binarySha256: sha256Hex(elf),
    binarySizeBytes: elf.length,
    license: {
      spdx: base.license.spdx,
      source: base.license.source,
      texts: [{ file: "COPYING", sha256: sha256Hex(licenseBytes) }],
    },
  };
  return { elf, pkg, licenseBytes };
};

/** Install the fixture helper and notices the way a helper-bearing bundle ships them. */
export const installCatatonitFixture = async (
  runtimeBinDir: string,
  fixture: ReturnType<typeof catatonitFixture>,
): Promise<void> => {
  await mkdir(join(runtimeBinDir, "licenses", "catatonit"), { recursive: true, mode: 0o700 });
  await writeFile(join(runtimeBinDir, "catatonit"), fixture.elf);
  await chmod(join(runtimeBinDir, "catatonit"), 0o755);
  await writeFile(join(runtimeBinDir, "licenses", "catatonit", "COPYING"), fixture.licenseBytes);
};
