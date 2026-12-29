import { chmod, lstat, mkdir, readdir } from "node:fs/promises";
import { isErrnoCode } from "@lando/sdk/errors";
import {
  InheritedDirectoryAccessError,
  type PrivateFileAccess,
  PrivateFileAccessError,
} from "./private-file-access.ts";

export interface StageDirectory {
  readonly path: string;
  readonly assertCurrent: () => Promise<void>;
}

const ownedDirectory = async (path: string) => {
  // Distinct NTFS file IDs can round to the same Number.
  const stat = await lstat(path, { bigint: true });
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (process.platform !== "win32" && Number(stat.uid) !== process.getuid?.())
  )
    throw new PrivateFileAccessError(path);
  return stat;
};

/** Recheck the directory identity before cleanup, which can run long after publication. */
const stageDirectory = async (path: string): Promise<StageDirectory> => {
  const identity = await ownedDirectory(path);
  if (process.platform !== "win32" && (identity.mode & 0o777n) !== 0o700n)
    throw new PrivateFileAccessError(path);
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
  const directory = await stageDirectory(path).catch((cause: unknown) => {
    if (isErrnoCode(cause, "ENOENT")) return undefined;
    throw cause;
  });
  if (!directory) return undefined;
  try {
    await access.verify(path, "directory");
  } catch (cause) {
    // A Windows creator can stop between mkdir and protecting the ACL. No claim can exist yet.
    if (!(cause instanceof InheritedDirectoryAccessError) || cause.path !== path) throw cause;
    await directory.assertCurrent();
    const empty = (await readdir(path)).length === 0;
    await directory.assertCurrent();
    if (empty) return undefined;
    // A concurrent creator may have finished while we were checking.
    await access.verify(path, "directory");
  }
  return directory;
};

/** Only tighten a real staging directory belonging to the current user, never a link target. */
export const prepareStageDirectory = async (access: PrivateFileAccess, path: string) => {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await ownedDirectory(path);
  await chmod(path, 0o700);
  await access.enforce(path, "directory");
  const directory = await stageDirectory(path);
  await access.verify(path, "directory");
  return directory;
};
