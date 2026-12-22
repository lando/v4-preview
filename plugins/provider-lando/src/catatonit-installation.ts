import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { readManagedBundleMarker } from "@lando/container-runtime/podman/managed-status-io";

import { sha256Hex } from "@lando/sdk/digest";
import { isErrnoCode } from "@lando/sdk/errors";

import { DebianArchiveError, verifyStaticCatatonit } from "./catatonit-payload.ts";
import { type CatatonitPackage, managedCatatonitNoticesDir } from "./catatonit-pins.ts";

export const readInstalledRuntimeVersion = readManagedBundleMarker;

export const isUsableManagedCatatonit = async (path: string, pkg: CatatonitPackage): Promise<boolean> => {
  try {
    const info = await lstat(path);
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      (info.mode & 0o7777) !== 0o755 ||
      (process.getuid !== undefined && info.uid !== process.getuid())
    )
      return false;
    verifyStaticCatatonit(new Uint8Array(await readFile(path)), pkg);
    return true;
  } catch (cause) {
    if (cause instanceof DebianArchiveError || isErrnoCode(cause, "ENOENT")) return false;
    throw cause;
  }
};

/** Verify pinned license text files under licenses/catatonit as shipped in the bundle. */
export const verifyManagedCatatonitNotices = async (
  runtimeBinDir: string,
  pkg: CatatonitPackage,
): Promise<boolean> => {
  const dir = managedCatatonitNoticesDir(runtimeBinDir);
  try {
    for (const text of pkg.license.texts) {
      const path = join(dir, text.file);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink()) return false;
      if (sha256Hex(new Uint8Array(await readFile(path))) !== text.sha256) return false;
    }
    return true;
  } catch (cause) {
    if (isErrnoCode(cause, "ENOENT")) return false;
    throw cause;
  }
};
