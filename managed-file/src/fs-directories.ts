import { lstat, mkdir, rmdir } from "node:fs/promises";
import { dirname } from "node:path";
import { isErrnoCode } from "@lando/sdk/errors";
import { syncDirectory } from "@lando/state-store/atomic";
import { PathSafetyError, resolveContainedPath, statMaybe } from "./fs-safety.ts";

/** Create missing directories one level at a time inside `root`, rejecting symlinks. Appends each new one to `made`. */
export const ensureContainedDirectories = async (
  root: string,
  relParents: readonly string[],
  made: string[] = [],
): Promise<void> => {
  const dirsToSync = new Set<string>();
  for (const relParent of relParents) {
    const { absolutePath } = await resolveContainedPath({
      root,
      relativePath: relParent,
      allowMissingParents: false,
    });
    const existing = await statMaybe(absolutePath);
    if (existing !== null) {
      if (!existing.isDirectory() || existing.isSymbolicLink()) {
        throw new PathSafetyError("conflict", relParent, "Expected a directory.");
      }
      continue;
    }
    try {
      await mkdir(absolutePath, { mode: 0o755 });
      made.push(relParent);
    } catch (cause) {
      if (!isErrnoCode(cause, "EEXIST")) throw cause;
    }
    const created = await lstat(absolutePath);
    if (!created.isDirectory() || created.isSymbolicLink()) {
      throw new PathSafetyError("conflict", relParent, "Created path is not a directory.");
    }
    dirsToSync.add(dirname(absolutePath));
    dirsToSync.add(absolutePath);
  }
  for (const dir of dirsToSync) await syncDirectory(dir);
};

/** Undo `ensureContainedDirectories`: remove what it made, deepest first, keeping any that hold a file. */
export const removeEmptyDirectories = async (root: string, made: readonly string[]): Promise<void> => {
  for (const relParent of made.toReversed()) {
    const { absolutePath } = await resolveContainedPath({
      root,
      relativePath: relParent,
      allowMissingParents: true,
    });
    await rmdir(absolutePath).catch((cause: unknown) => {
      if (!isErrnoCode(cause, "ENOENT") && !isErrnoCode(cause, "ENOTEMPTY")) throw cause;
    });
  }
};

/** Ensure an internal private directory tree under canonical `boundary` exists (mode 0700). */
export const ensurePrivateDirectory = async (
  path: string,
  boundary: string,
  createDirectory = true,
): Promise<void> => {
  const parent = dirname(path);
  if (path !== boundary) {
    if (parent === path) throw new PathSafetyError("path", path, "Directory escapes boundary.");
    await ensurePrivateDirectory(parent, boundary, createDirectory);
  }
  const stats = await statMaybe(path);
  if (stats !== null) {
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
      throw new PathSafetyError("path", path, "Expected a real directory.");
    }
    return;
  }
  if (!createDirectory) return;
  try {
    await mkdir(path, { mode: 0o700, recursive: path === boundary });
  } catch (cause) {
    if (!isErrnoCode(cause, "EEXIST")) throw cause;
  }
  const created = await lstat(path);
  if (!created.isDirectory() || created.isSymbolicLink()) {
    throw new PathSafetyError("path", path, "Created path is not a real directory.");
  }
  await syncDirectory(dirname(path));
};

/** Sync each unique parent directory of `paths` once. */
export const syncUniqueDirectories = async (paths: readonly string[]): Promise<void> => {
  for (const dir of new Set(paths.map((filePath) => dirname(filePath)))) {
    await syncDirectory(dir);
  }
};
