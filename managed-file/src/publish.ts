import { randomUUID } from "node:crypto";
import { link, lstat, open, rename, unlink } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { managedFileLedgerPath } from "@lando/paths";
import { sha256Hex } from "@lando/sdk/digest";
import { errnoCode, isErrnoCode } from "@lando/sdk/errors";
import { syncDirectory } from "@lando/state-store/atomic";
import { type PrivateFileAccess, PrivateFileAccessError } from "@lando/state-store/private-file-access";
import { type FileAccess, applyFileAccess } from "@lando/state-store/replaced-access";
import {
  HardlinkUnsupportedError,
  PathSafetyError,
  PublishConflictError,
  isOwnerPrivateStats,
  readVerifiedFile,
  resolveContainedPath,
  statMaybe,
} from "./fs-safety.ts";

export { HardlinkUnsupportedError, PublishConflictError };

export interface StagedTempFile {
  readonly path: string;
  readonly dev: string;
  readonly ino: string;
}

export interface WriteTempInput {
  readonly directory: string;
  readonly prefix: string;
  readonly exactName?: string;
  readonly bytes: Uint8Array;
  readonly mode: number;
  /** Access of the file this one replaces; its group and ACL come with `mode`. */
  readonly replaced?: FileAccess | undefined;
  readonly ownerPrivate?: boolean;
  readonly privateFileAccess: PrivateFileAccess;
}

export const removeOwnedTemp = async (temp: StagedTempFile | undefined): Promise<void> => {
  if (temp === undefined) return;
  try {
    const current = await statMaybe(temp.path);
    if (
      current?.isFile() &&
      !current.isSymbolicLink() &&
      String(current.dev) === temp.dev &&
      String(current.ino) === temp.ino
    ) {
      await unlink(temp.path);
    }
  } catch (cause) {
    if (!isErrnoCode(cause, "ENOENT")) return;
  }
};

/**
 * Write complete bytes to an exclusive temp file, enforce mode + ACLs
 * (including Windows owner-write bit), and fsync BEFORE returning.
 */
export const createCompleteTempFile = async (input: WriteTempInput): Promise<StagedTempFile> => {
  const tempPath = join(input.directory, input.exactName ?? `${input.prefix}.${randomUUID()}`);
  const handle = await open(tempPath, "wx", 0o600);
  const identity = await handle.stat();
  const staged: StagedTempFile = {
    path: tempPath,
    dev: String(identity.dev),
    ino: String(identity.ino),
  };
  try {
    try {
      await handle.chmod(0o600);
      if (input.ownerPrivate) {
        await input.privateFileAccess.enforce(tempPath);
        const current = await lstat(tempPath);
        if (String(current.dev) !== staged.dev || String(current.ino) !== staged.ino) {
          throw new PathSafetyError("path", tempPath, "Temp file identity drifted during ACL enforcement.");
        }
      }
      await handle.writeFile(input.bytes);
      if (input.replaced !== undefined) {
        await applyFileAccess(handle, tempPath, { ...input.replaced, mode: input.mode });
      } else if (input.mode !== 0o600) {
        await handle.chmod(input.mode);
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    return staged;
  } catch (cause) {
    await removeOwnedTemp(staged);
    throw cause;
  }
};

export const isHardlinkUnsupported = (cause: unknown): boolean => {
  const code = errnoCode(cause);
  return (
    code === "EXDEV" ||
    code === "ENOTSUP" ||
    code === "EOPNOTSUPP" ||
    code === "ENOSYS" ||
    code === "EPERM" ||
    code === "EMLINK" ||
    (process.platform === "win32" && code === "EISDIR")
  );
};

/** What a failed exclusive link to `targetPath` means. */
export const linkFailure = (cause: unknown, targetPath: string): unknown => {
  if (isErrnoCode(cause, "EEXIST")) return new PublishConflictError(targetPath, "Target already exists.");
  if (isHardlinkUnsupported(cause)) return new HardlinkUnsupportedError(targetPath);
  return cause;
};

/**
 * Atomically publish a complete temp inode onto `targetPath` without ever
 * replacing an existing occupant (including a dangling symlink). Fails closed
 * if the filesystem rejects hard links instead of falling back to racy rename.
 */
export const publishNoReplace = async (temp: StagedTempFile, targetPath: string): Promise<void> => {
  try {
    await link(temp.path, targetPath);
  } catch (cause) {
    throw linkFailure(cause, targetPath);
  } finally {
    await removeOwnedTemp(temp);
  }
};

/** Publish a complete temp inode by atomically replacing `targetPath`. */
export const publishReplace = async (temp: StagedTempFile, targetPath: string): Promise<void> => {
  try {
    await rename(temp.path, targetPath);
  } catch (cause) {
    await removeOwnedTemp(temp);
    throw cause;
  }
};

const isMatchingPrivateBackup = async (
  path: string,
  expectedDigest: string,
  privateFileAccess: PrivateFileAccess,
): Promise<boolean> => {
  const stats = await statMaybe(path);
  if (
    stats === null ||
    !stats.isFile() ||
    stats.isSymbolicLink() ||
    stats.nlink !== 1 ||
    !isOwnerPrivateStats(stats)
  ) {
    return false;
  }
  try {
    await privateFileAccess.verify(path);
  } catch (cause) {
    if (cause instanceof PrivateFileAccessError) return false;
    throw cause;
  }
  const snap = await readVerifiedFile(path);
  return snap.present && snap.digest === expectedDigest;
};

export interface EnsureBackupInput {
  readonly root: string;
  readonly relativePath: string;
  readonly beforeBytes: Uint8Array;
  readonly beforeDigest: string;
  readonly privateFileAccess: PrivateFileAccess;
  /** Owner-only off-tree directory (e.g. batch stagingDir) preferred for backup temps so appRoot stays temp-free on same-fs. */
  readonly tempDir?: string;
  readonly syncParent?: boolean;
}

/**
 * Publish an immutable owner-only backup without opening the canonical backup
 * name before its bytes are flushed (#3067). Prefers staging inside `tempDir`
 * outside `appRoot`, validates containment before linking, reuses a verified
 * match, and falls back to an alternate immutable name when a mismatching
 * occupant already sits at the canonical name.
 */
export const ensureVerifiedBackup = async (input: EnsureBackupInput): Promise<string> => {
  const canonicalRel = `${input.relativePath}.bak.${input.beforeDigest}`;
  const { absolutePath: canonicalAbs } = await resolveContainedPath({
    root: input.root,
    relativePath: canonicalRel,
    allowMissingParents: false,
  });
  if (await isMatchingPrivateBackup(canonicalAbs, input.beforeDigest, input.privateFileAccess)) {
    return canonicalRel;
  }
  const tryPublish = async (rel: string): Promise<boolean> => {
    const { absolutePath: abs } = await resolveContainedPath({
      root: input.root,
      relativePath: rel,
      allowMissingParents: false,
    });
    const publishFrom = async (directory: string): Promise<"ok" | "exists" | "exdev"> => {
      const temp = await createCompleteTempFile({
        directory,
        prefix: `.lando-bak-tmp.${basename(abs)}`,
        bytes: input.beforeBytes,
        mode: 0o600,
        ownerPrivate: true,
        privateFileAccess: input.privateFileAccess,
      });
      try {
        try {
          await link(temp.path, abs);
        } catch (cause) {
          if (isErrnoCode(cause, "EEXIST")) return "exists";
          if (isErrnoCode(cause, "EXDEV")) return "exdev";
          if (isHardlinkUnsupported(cause)) throw new HardlinkUnsupportedError(abs);
          throw cause;
        }
      } finally {
        await removeOwnedTemp(temp);
      }
      if (input.syncParent !== false) await syncDirectory(dirname(abs));
      return "ok";
    };

    if (input.tempDir !== undefined) {
      const outcome = await publishFrom(input.tempDir);
      if (outcome === "ok") return true;
      if (outcome === "exists") return false;
    }
    const local = await publishFrom(dirname(abs));
    return local === "ok";
  };

  if ((await statMaybe(canonicalAbs)) === null) {
    if (await tryPublish(canonicalRel)) return canonicalRel;
    if (await isMatchingPrivateBackup(canonicalAbs, input.beforeDigest, input.privateFileAccess)) {
      return canonicalRel;
    }
  }
  const alternateRel = `${canonicalRel}.${randomUUID().slice(0, 8)}`;
  if (!(await tryPublish(alternateRel))) {
    throw new PublishConflictError(alternateRel, "Could not publish verified alternate backup.");
  }
  return alternateRel;
};

export const managedStateDirForRoot = (root: string, userDataRoot: string): string =>
  dirname(
    managedFileLedgerPath(
      userDataRoot,
      `${basename(root).replace(/[^A-Za-z0-9._-]/gu, "-")}-${sha256Hex(root)}`,
      sep === "\\" ? "win32" : "linux",
    ),
  );
