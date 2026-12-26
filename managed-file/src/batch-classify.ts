import { constants } from "node:fs";
import { open, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { sha256Hex } from "@lando/sdk/digest";
import { isErrnoCode } from "@lando/sdk/errors";
import { crossFsTempName } from "./batch-entry.ts";
import type { BatchEntry, BatchFileState, BatchJournal } from "./batch-journal.ts";
import {
  isOwnerPrivateStats,
  modesMatch,
  readVerifiedFile,
  resolveContainedPath,
  statMaybe,
} from "./fs-safety.ts";

export type RecoveryStep = "applied" | "linked-create" | "applied-needs-mode" | "pending" | "conflict";

const sameFileState = (
  actual: Awaited<ReturnType<typeof readVerifiedFile>>,
  expected: BatchFileState,
): boolean => {
  if (actual.present !== expected.present) return false;
  if (!actual.present || !expected.present) return true;
  return actual.digest === expected.digest && modesMatch(actual.mode, expected.mode);
};

const ownerExecutes = (mode: number): boolean => process.platform !== "win32" && (mode & 0o100) !== 0;

const readLinkedDigest = async (path: string): Promise<string | null> => {
  try {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stats = await handle.stat();
      if (!stats.isFile()) return null;
      return sha256Hex(await handle.readFile());
    } finally {
      await handle.close();
    }
  } catch (cause) {
    if (isErrnoCode(cause, "ENOENT") || isErrnoCode(cause, "ELOOP")) return null;
    throw cause;
  }
};

export const classifyRecoveryEntry = async (
  root: string,
  journal: BatchJournal,
  entry: BatchEntry,
  allowMissingParents = false,
): Promise<RecoveryStep> => {
  const { absolutePath: targetAbs } = await resolveContainedPath({
    root,
    relativePath: entry.path,
    allowMissingParents,
  });
  const stagePath = entry.stageFile === undefined ? undefined : join(journal.stagingDir, entry.stageFile);
  const [targetStats, stageStats] = await Promise.all([
    statMaybe(targetAbs),
    stagePath === undefined ? Promise.resolve(null) : statMaybe(stagePath),
  ]);

  const linkedCreate =
    entry.kind === "create" &&
    targetStats !== null &&
    stageStats !== null &&
    targetStats.isFile() &&
    !targetStats.isSymbolicLink() &&
    stageStats.isFile() &&
    !stageStats.isSymbolicLink() &&
    targetStats.dev === stageStats.dev &&
    targetStats.ino === stageStats.ino &&
    targetStats.nlink === 2;

  if (entry.kind === "create" && entry.secret === true) {
    if (targetStats === null) return "pending";
    const landed =
      targetStats.isFile() &&
      targetStats.nlink === 1 &&
      modesMatch(targetStats.mode, 0o600) &&
      !modesMatch(entry.after.mode, 0o600)
        ? "applied-needs-mode"
        : "applied";
    // Publication removes the stage. A later edit to the target belongs to the user.
    if (stageStats === null) return landed;
    if (!stageStats.isFile() || !isOwnerPrivateStats(stageStats)) return "conflict";
    if (linkedCreate) return "linked-create";
    if (!targetStats.isFile() || targetStats.nlink !== 1 || stageStats.nlink !== 1) return "conflict";
    const [target, staged] = await Promise.all([
      readVerifiedFile(targetAbs),
      readVerifiedFile(join(journal.stagingDir, entry.stageFile)),
    ]);
    return target.present &&
      staged.present &&
      target.digest === staged.digest &&
      (landed === "applied-needs-mode" || modesMatch(target.mode, entry.after.mode))
      ? landed
      : "conflict";
  }

  if (linkedCreate) {
    return (await readLinkedDigest(targetAbs)) === entry.after.digest ? "linked-create" : "conflict";
  }

  const isOwnedLeftoverStage = async (): Promise<boolean> => {
    if (stageStats === null || stagePath === undefined || !entry.after.present) return false;
    if (!stageStats.isFile() || stageStats.isSymbolicLink() || !isOwnerPrivateStats(stageStats)) {
      return false;
    }
    return (await readLinkedDigest(stagePath)) === entry.after.digest;
  };

  const current = await readVerifiedFile(targetAbs);
  const stageClear = stageStats === null || (await isOwnedLeftoverStage());
  if (entry.kind === "create" && current.present && stageClear && current.digest === entry.after.digest) {
    // Publication removes the stage before it sets the mode, so a file beside its stage is never Lando's to chmod.
    if (stageStats === null && modesMatch(current.mode, 0o600) && !modesMatch(entry.after.mode, 0o600))
      return "applied-needs-mode";
    return ownerExecutes(current.mode) === ownerExecutes(entry.after.mode) ? "applied" : "conflict";
  }
  if (sameFileState(current, entry.after) && stageClear) return "applied";
  if (
    entry.after.present &&
    current.present &&
    stageClear &&
    current.digest === entry.after.digest &&
    modesMatch(current.mode, 0o600) &&
    !modesMatch(entry.after.mode, 0o600)
  ) {
    return "applied-needs-mode";
  }
  if (entry.kind === "create" ? !current.present : sameFileState(current, entry.before)) {
    return "pending";
  }
  return "conflict";
};

export const cleanupCrossFsTemps = async (root: string, journal: BatchJournal): Promise<void> => {
  for (const [index, entry] of journal.entries.entries()) {
    const tempPath = join(dirname(resolve(root, entry.path)), crossFsTempName(journal.id, index));
    const stats = await statMaybe(tempPath);
    // The copy gets its final mode before it is linked, so either mode can be left behind.
    const finished = entry.after.present && stats !== null && modesMatch(stats.mode, entry.after.mode);
    if (stats?.isFile() && !stats.isSymbolicLink() && (finished || isOwnerPrivateStats(stats))) {
      await unlink(tempPath).catch((cause: unknown) => {
        if (!isErrnoCode(cause, "ENOENT")) throw cause;
      });
    }
  }
};
