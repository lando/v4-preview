import { sha256Hex } from "@lando/sdk/digest";

import type { CatatonitPackage } from "./catatonit-pins.ts";

export class CatatonitVerificationError extends Error {}

export const verifyStaticCatatonit = (
  bytes: Uint8Array,
  pkg: Pick<CatatonitPackage, "binarySizeBytes" | "binarySha256" | "elfMachine">,
): void => {
  if (bytes.length !== pkg.binarySizeBytes || sha256Hex(bytes) !== pkg.binarySha256) {
    throw new CatatonitVerificationError("Catatonit binary digest or size does not match its pin.");
  }
  if (bytes.length < 64 || Buffer.from(bytes.subarray(0, 7)).toString("hex") !== "7f454c46020101") {
    throw new CatatonitVerificationError("Catatonit must be a little-endian ELF64 executable.");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint16(18, true) !== pkg.elfMachine || view.getUint16(16, true) !== 2) {
    throw new CatatonitVerificationError("Catatonit ELF architecture or executable type is incorrect.");
  }
  const offset = Number(view.getBigUint64(32, true));
  const size = view.getUint16(54, true);
  const count = view.getUint16(56, true);
  if (
    !Number.isSafeInteger(offset) ||
    offset < 64 ||
    size < 56 ||
    count === 0 ||
    offset + size * count > bytes.length
  ) {
    throw new CatatonitVerificationError("Catatonit has an invalid ELF program header table.");
  }
  let load = false;
  for (let i = 0; i < count; i++) {
    const type = view.getUint32(offset + i * size, true);
    if (type === 2 || type === 3)
      throw new CatatonitVerificationError("Catatonit must be static, without PT_DYNAMIC or PT_INTERP.");
    if (type === 1) load = true;
  }
  if (!load) throw new CatatonitVerificationError("Catatonit has no ELF load segment.");
};
