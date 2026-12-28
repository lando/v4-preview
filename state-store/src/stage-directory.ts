import { chmod, lstat, mkdir } from "node:fs/promises";
import { isErrnoCode } from "@lando/sdk/errors";
import { type PrivateFileAccess, PrivateFileAccessError } from "./private-file-access.ts";

export interface StageDirectory {
  readonly path: string;
  readonly assertCurrent: () => Promise<void>;
}

const ownedDirectory = async (path: string) => {
  const stat = await lstat(path);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (process.platform !== "win32" && stat.uid !== process.getuid?.())
  )
    throw new PrivateFileAccessError(path);
  return stat;
};

/** Recheck the directory identity before cleanup, which can run long after publication. */
const verifyDirectory = async (access: PrivateFileAccess, path: string): Promise<StageDirectory> => {
  const identity = await ownedDirectory(path);
  if (process.platform !== "win32" && (identity.mode & 0o777) !== 0o700)
    throw new PrivateFileAccessError(path);
  await access.verify(path, "directory");
  return {
    path,
    assertCurrent: async () => {
      const current = await ownedDirectory(path);
      if (identity.dev !== current.dev || identity.ino !== current.ino)
        throw new PrivateFileAccessError(path);
    },
  };
};

/** Inspect without creating a directory or changing its permissions. */
export const existingStageDirectory = async (access: PrivateFileAccess, path: string) => {
  try {
    return await verifyDirectory(access, path);
  } catch (cause) {
    if (isErrnoCode(cause, "ENOENT")) return undefined;
    throw cause;
  }
};

/** Only tighten a real staging directory belonging to the current user, never a link target. */
export const prepareStageDirectory = async (access: PrivateFileAccess, path: string) => {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await ownedDirectory(path);
  await chmod(path, 0o700);
  await access.enforce(path, "directory");
  return verifyDirectory(access, path);
};
