import { constants } from "node:fs";
import { link, open, rename, unlink } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { isPathWithin } from "@lando/paths";
import { isErrnoCode } from "@lando/sdk/errors";
import type { PrivateFileAccess } from "@lando/state-store/private-file-access";
import {
  type FileAccess,
  adoptFileGroup,
  applyFileAccess,
  readFileAccess,
} from "@lando/state-store/replaced-access";
import { batchError } from "./batch-error.ts";
import type { BatchEntry } from "./batch-journal.ts";
import {
  HardlinkUnsupportedError,
  PublishConflictError,
  isOwnerPrivateStats,
  modesMatch,
  readVerifiedFile,
  resolveContainedPath,
  statMaybe,
} from "./fs-safety.ts";
import {
  createCompleteTempFile,
  ensureVerifiedBackup,
  isHardlinkUnsupported,
  publishNoReplace,
  publishReplace,
} from "./publish.ts";

export type BatchCheckpoint =
  | "staging-recorded"
  | "backup-created"
  | "stage-created"
  | "prepared"
  | "committing"
  | "after-mutation"
  | "committed"
  | "recovering"
  | "after-recovery-mutation"
  | "recovered";

export interface PreparedBatch {
  readonly id: string;
  readonly journalPath: string;
}

export interface BatchReceipt {
  readonly id: string;
  readonly written: readonly string[];
  readonly removed: readonly string[];
  readonly backups: readonly string[];
  /** Secret creates are listed only in `written` because they have no digest. */
  readonly created: readonly { readonly path: string; readonly digest: string; readonly mode: number }[];
}

export const buildBatchReceipt = (id: string, entries: readonly BatchEntry[]): BatchReceipt => ({
  id,
  written: entries
    .filter((entry) => entry.after.present)
    .map((entry) => entry.path)
    .sort(),
  removed: entries
    .filter((entry) => !entry.after.present)
    .map((entry) => entry.path)
    .sort(),
  backups: entries.flatMap((entry) =>
    entry.before.present && entry.before.backup !== undefined ? [entry.before.backup] : [],
  ),
  created: entries
    .flatMap((entry) =>
      entry.kind === "create" && entry.secret !== true
        ? [{ path: entry.path, digest: entry.after.digest, mode: entry.after.mode }]
        : [],
    )
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0)),
});

export const verifyCommitEntries = async (root: string, entries: readonly BatchEntry[]): Promise<void> => {
  for (const entry of entries) {
    const { absolutePath } = await resolveContainedPath({
      root,
      relativePath: entry.path,
      allowMissingParents: entry.kind === "create",
      checkTargetRegular: true,
    });
    if (entry.kind === "create") {
      if ((await statMaybe(absolutePath)) !== null) {
        throw batchError("conflict", "commit", { path: entry.path, conflicting: [entry.path] });
      }
      continue;
    }
    const snap = await readVerifiedFile(absolutePath);
    if (
      snap.present !== entry.before.present ||
      (entry.before.present && (!snap.present || snap.digest !== entry.before.digest))
    ) {
      throw batchError("conflict", "commit", { path: entry.path, conflicting: [entry.path] });
    }
  }
};

export const crossFsTempName = (batchId: string, index: number): string =>
  `.lando-tmp.${batchId.slice(0, 8)}.${index}`;

export const applyTargetMode = async (path: string, mode: number, replaced?: FileAccess): Promise<void> => {
  const handle = await open(path, constants.O_RDWR | constants.O_NOFOLLOW);
  try {
    if (replaced === undefined) await handle.chmod(mode);
    else await applyFileAccess(handle, path, { ...replaced, mode });
    await handle.sync();
  } finally {
    await handle.close();
  }
};

/**
 * Give a stage the group of the file it replaces while it is still owner-only, and return the mode it
 * ends with. The journal then records a mode that recovery can apply without knowing the group.
 */
const settleStageGroup = async (stage: string, target: string, mode: number): Promise<number> => {
  if (process.platform === "win32") return mode;
  const replaced = await readFileAccess(target);
  if (replaced === undefined) return mode;
  const handle = await open(stage, constants.O_RDWR | constants.O_NOFOLLOW);
  try {
    const settled = await adoptFileGroup(handle, replaced.gid, mode);
    await handle.sync();
    return settled;
  } finally {
    await handle.close();
  }
};

const stageRecoveryBackup = async (input: {
  readonly root: string;
  readonly stagingDir: string;
  readonly index: number;
  readonly beforeBytes: Uint8Array;
  readonly privateFileAccess: PrivateFileAccess;
}): Promise<string> => {
  const target = await resolveContainedPath({
    root: input.stagingDir,
    relativePath: `${input.index}.before`,
  });
  const temp = await createCompleteTempFile({
    directory: input.stagingDir,
    prefix: ".before-",
    bytes: input.beforeBytes,
    mode: 0o600,
    ownerPrivate: true,
    privateFileAccess: input.privateFileAccess,
  });
  await rename(temp.path, target.absolutePath);
  return isPathWithin(input.root, target.absolutePath)
    ? relative(input.root, target.absolutePath)
    : target.absolutePath;
};

export const stagePlannedEntry = async (input: {
  readonly root: string;
  readonly stagingDir: string;
  readonly entry: BatchEntry;
  readonly beforeBytes: Uint8Array;
  readonly afterBytes: Uint8Array;
  readonly index: number;
  readonly privateFileAccess: PrivateFileAccess;
  readonly backupRetention: "permanent" | "transaction";
  readonly onBackup?: () => Promise<void>;
  readonly onStage?: () => Promise<void>;
}): Promise<{ readonly entry: BatchEntry; readonly backupPath?: string }> => {
  let entry = input.entry;
  let backupPath: string | undefined;
  if (entry.kind !== "create" && entry.before.present) {
    const backupRel =
      input.backupRetention === "transaction"
        ? await stageRecoveryBackup(input)
        : await ensureVerifiedBackup({
            root: input.root,
            relativePath: entry.path,
            beforeBytes: input.beforeBytes,
            beforeDigest: entry.before.digest,
            privateFileAccess: input.privateFileAccess,
            tempDir: input.stagingDir,
            syncParent: false,
          });
    backupPath = resolve(input.root, backupRel);
    entry = { ...entry, before: { ...entry.before, backup: backupRel } };
    await input.onBackup?.();
  }
  if (entry.after.present && entry.stageFile !== undefined) {
    // Keep stage files strictly 0o600 in stagingDir; apply final mode only after publication.
    const temp = await createCompleteTempFile({
      directory: input.stagingDir,
      prefix: `.tmp-${input.index}`,
      bytes: input.afterBytes,
      mode: 0o600,
      ownerPrivate: true,
      privateFileAccess: input.privateFileAccess,
    });
    const stage = join(input.stagingDir, entry.stageFile);
    await rename(temp.path, stage);
    if (entry.kind === "write" && entry.secret !== true) {
      const mode = await settleStageGroup(stage, resolve(input.root, entry.path), entry.after.mode);
      entry = { ...entry, after: { ...entry.after, mode } };
    }
    await input.onStage?.();
  }
  return backupPath === undefined ? { entry } : { entry, backupPath };
};

export interface PublishEntryInput {
  readonly root: string;
  readonly batchId: string;
  readonly stagingDir: string;
  readonly entry: BatchEntry;
  readonly index: number;
  readonly privateFileAccess: PrivateFileAccess;
  readonly phase: "commit" | "recover";
}

const verifyStagePath = async (
  input: PublishEntryInput,
): Promise<{ readonly path: string; readonly bytes: Uint8Array }> => {
  if (!input.entry.after.present || input.entry.stageFile === undefined) {
    throw batchError("journal", input.phase, { path: input.entry.path });
  }
  const stagePath = join(input.stagingDir, input.entry.stageFile);
  const stats = await statMaybe(stagePath);
  if (
    stats === null ||
    !stats.isFile() ||
    stats.isSymbolicLink() ||
    stats.nlink !== 1 ||
    !isOwnerPrivateStats(stats)
  ) {
    throw batchError("conflict", input.phase, { path: input.entry.path, conflicting: [input.entry.path] });
  }
  await input.privateFileAccess.verify(stagePath);
  const snap = await readVerifiedFile(stagePath);
  const digest = input.entry.after.digest;
  if (!snap.present || (digest !== undefined && snap.digest !== digest)) {
    throw batchError("conflict", input.phase, { path: input.entry.path, conflicting: [input.entry.path] });
  }
  return { path: stagePath, bytes: snap.bytes };
};

/**
 * Publish one staged entry to its contained target.
 * - Re-verifies expected before-state immediately before write/remove.
 * - Keeps stage files 0o600 until linked/renamed, unlinks create stages
 *   immediately, and applies final mode afterward so recovery stays consistent.
 * - Falls back to a deterministic cross-fs temp on EXDEV; fails closed when
 *   the destination filesystem rejects hard links for create.
 */
export const publishBatchEntry = async (input: PublishEntryInput): Promise<string> => {
  const { absolutePath } = await resolveContainedPath({
    root: input.root,
    relativePath: input.entry.path,
    checkTargetRegular: true,
  });
  if (input.entry.kind === "remove" || input.entry.kind === "write") {
    const current = await readVerifiedFile(absolutePath);
    const before = input.entry.before;
    const matches =
      current.present === before.present &&
      (!before.present ||
        (current.present && current.digest === before.digest && modesMatch(current.mode, before.mode)));
    if (!matches) {
      throw batchError("conflict", input.phase, { path: input.entry.path, conflicting: [input.entry.path] });
    }
  }
  if (input.entry.kind === "remove") {
    await unlink(absolutePath);
    return absolutePath;
  }

  const stage = await verifyStagePath(input);
  const mode = input.entry.after.present ? input.entry.after.mode : 0o600;
  const ownerPrivate = input.entry.secret === true || mode === 0o600;
  const replaced =
    input.entry.kind === "write" && input.entry.secret !== true
      ? await readFileAccess(absolutePath)
      : undefined;

  try {
    if (input.entry.kind === "create") {
      await link(stage.path, absolutePath);
      await unlink(stage.path).catch((cause: unknown) => {
        if (!isErrnoCode(cause, "ENOENT")) throw cause;
      });
      if (!modesMatch(0o600, mode)) await applyTargetMode(absolutePath, mode);
      return absolutePath;
    }
    await rename(stage.path, absolutePath);
    if (replaced !== undefined || !modesMatch(0o600, mode))
      await applyTargetMode(absolutePath, mode, replaced);
    return absolutePath;
  } catch (cause) {
    if (isErrnoCode(cause, "EEXIST")) {
      throw new PublishConflictError(input.entry.path, "Target already exists.");
    }
    if (!isErrnoCode(cause, "EXDEV")) {
      if (input.entry.kind === "create" && isHardlinkUnsupported(cause)) {
        throw new HardlinkUnsupportedError(input.entry.path);
      }
      throw cause;
    }
  }

  // Cross-filesystem fallback: deterministic temp name so recovery can reap it if killed mid-publish.
  // Keep a secret create readable for byte comparison until its stage is removed.
  const secretCreate = input.entry.kind === "create" && input.entry.secret === true;
  const temp = await createCompleteTempFile({
    directory: dirname(absolutePath),
    prefix: "",
    exactName: crossFsTempName(input.batchId, input.index),
    bytes: stage.bytes,
    mode: secretCreate ? 0o600 : mode,
    replaced,
    ownerPrivate,
    privateFileAccess: input.privateFileAccess,
  });
  if (input.entry.kind === "create") {
    await publishNoReplace(temp, absolutePath);
  } else {
    await publishReplace(temp, absolutePath);
  }
  await unlink(stage.path).catch((cause: unknown) => {
    if (!isErrnoCode(cause, "ENOENT")) throw cause;
  });
  if (secretCreate && !modesMatch(0o600, mode)) await applyTargetMode(absolutePath, mode);
  return absolutePath;
};
