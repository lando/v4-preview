import { type Stats, constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { sha256Hex } from "@lando/sdk/digest";
import { isErrnoCode } from "@lando/sdk/errors";
import { realpathOrDeepestExisting } from "@lando/state-store/paths";

export interface VerifiedFileSnapshot {
  readonly present: true;
  readonly bytes: Uint8Array;
  readonly digest: string;
  readonly mode: number;
  readonly dev: string;
  readonly ino: string;
  readonly nlink: number;
}

export type FileSnapshot = { readonly present: false; readonly bytes: Uint8Array } | VerifiedFileSnapshot;

export class HardlinkUnsupportedError extends Error {
  constructor(readonly targetPath: string) {
    super("Filesystem rejected atomic hardlink creation.");
    this.name = "HardlinkUnsupportedError";
  }
}
export class PublishConflictError extends Error {
  constructor(
    readonly targetPath: string,
    message: string,
  ) {
    super(message);
    this.name = "PublishConflictError";
  }
}
export class PathSafetyError extends Error {
  constructor(
    readonly kind: "path" | "conflict",
    readonly targetPath: string,
    message: string,
  ) {
    super(message);
    this.name = "PathSafetyError";
  }
}

export const statMaybe = async (path: string): Promise<Stats | null> => {
  try {
    return await lstat(path);
  } catch (cause) {
    if (isErrnoCode(cause, "ENOENT")) return null;
    throw cause;
  }
};

export const canonicalRoot = async (path: string): Promise<string> => {
  const root = await realpath(path);
  if (!(await lstat(root)).isDirectory()) {
    throw new PathSafetyError("path", path, "App root is not a directory.");
  }
  return root;
};

export const modesMatch = (left: number, right: number): boolean => {
  const mask = process.platform === "win32" ? 0o200 : 0o777;
  return (left & mask) === (right & mask);
};

export const isOwnerPrivateStats = (stats: Pick<Stats, "mode" | "uid">): boolean =>
  process.platform === "win32" || ((stats.mode & 0o077) === 0 && stats.uid === process.getuid?.());

export const readUtf8Strict = (bytes: Uint8Array): string | null => {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (cause) {
    if (cause instanceof TypeError) return null;
    throw cause;
  }
};

const isInsideRoot = (root: string, target: string): string | null => {
  const rel = relative(root, target);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return rel;
};

export interface ResolveContainedInput {
  readonly root: string;
  readonly relativePath: string;
  readonly allowMissingParents?: boolean;
  readonly checkTargetRegular?: boolean;
}

export interface ContainedResolution {
  readonly absolutePath: string;
  readonly normalizedRelative: string;
  readonly missingParents: readonly string[];
}

/** Resolve `relativePath` strictly inside canonical `root`, rejecting traversal and parent symlinks. */
export const resolveContainedPath = async (input: ResolveContainedInput): Promise<ContainedResolution> => {
  const { root, relativePath } = input;
  if (relativePath === "" || isAbsolute(relativePath)) {
    throw new PathSafetyError("path", relativePath, "Path must be relative to the app root.");
  }
  const target = resolve(root, relativePath);
  const rel = isInsideRoot(root, target);
  if (rel === null) throw new PathSafetyError("path", relativePath, "Path escapes the app root.");
  if ((await realpath(root)) !== root) {
    throw new PathSafetyError("path", relativePath, "App root canonical path changed.");
  }
  const parts = rel.split(sep);
  const missingParents: string[] = [];
  let cursor = root;
  let missingSeen = false;
  for (const part of parts.slice(0, -1)) {
    if (part === "" || part === "." || part === "..") {
      throw new PathSafetyError("path", relativePath, "Invalid path segment.");
    }
    cursor = join(cursor, part);
    if (missingSeen) {
      missingParents.push(relative(root, cursor));
      continue;
    }
    const stats = await statMaybe(cursor);
    if (stats === null) {
      if (!input.allowMissingParents) {
        throw new PathSafetyError("path", relativePath, "Parent directory does not exist.");
      }
      missingSeen = true;
      missingParents.push(relative(root, cursor));
      continue;
    }
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
      throw new PathSafetyError("path", relativePath, "Parent path is not a real directory.");
    }
  }
  if (!missingSeen && (await realpath(dirname(target))) !== dirname(target)) {
    throw new PathSafetyError("path", relativePath, "Parent path resolves through a symbolic link.");
  }
  if (input.checkTargetRegular) {
    const targetStats = await statMaybe(target);
    if (
      targetStats !== null &&
      (!targetStats.isFile() || targetStats.isSymbolicLink() || targetStats.nlink !== 1)
    ) {
      throw new PathSafetyError("path", relativePath, "Target is not a regular unlinked file.");
    }
  }
  return { absolutePath: target, normalizedRelative: rel, missingParents };
};

/** Resolve `relPath` inside an already-canonicalized `canonicalBase`, following realpath on existing ancestors. */
export const resolveContainedLeaf = async (
  canonicalBase: string,
  relPath: string,
): Promise<string | null> => {
  if (relPath === "" || isAbsolute(relPath)) return null;
  const candidate = resolve(canonicalBase, relPath);
  if (isInsideRoot(canonicalBase, candidate) === null) return null;
  const resolved = await realpathOrDeepestExisting(candidate);
  return isInsideRoot(canonicalBase, resolved) === null ? null : resolved;
};

/** Read a regular file without following symlinks and verify inode stability across the read. */
export const readVerifiedFile = async (path: string): Promise<FileSnapshot> => {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (cause) {
    if (isErrnoCode(cause, "ENOENT")) return { present: false, bytes: new Uint8Array() };
    if (isErrnoCode(cause, "ELOOP")) throw new PathSafetyError("path", path, "Target is a symbolic link.");
    throw cause;
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink !== 1) {
      throw new PathSafetyError("path", path, "Target is not an ordinary regular file.");
    }
    const bytes = await handle.readFile();
    const after = await handle.stat();
    if (
      after.ino !== opened.ino ||
      after.size !== opened.size ||
      after.mtimeMs !== opened.mtimeMs ||
      after.ctimeMs !== opened.ctimeMs
    ) {
      throw new PathSafetyError("conflict", path, "File changed while being read.");
    }
    return {
      present: true,
      bytes,
      digest: sha256Hex(bytes),
      mode: opened.mode & 0o7777,
      dev: String(opened.dev),
      ino: String(opened.ino),
      nlink: opened.nlink,
    };
  } finally {
    await handle.close();
  }
};
