import { readdir, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isErrnoCode } from "@lando/sdk/errors";
import type { PrivateFileAccess } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { type RecoveryStep, classifyRecoveryEntry, cleanupCrossFsTemps } from "./batch-classify.ts";
import { type BatchCheckpoint, applyTargetMode, publishBatchEntry } from "./batch-entry.ts";
import { type ManagedFileTransactionError, batchError, batchIO } from "./batch-error.ts";
import {
  type BatchEntry,
  type BatchJournal,
  type BatchJournalStore,
  type BatchLock,
  bumpGeneration,
  openBatchJournal,
  removeStagingWorkspace,
} from "./batch-journal.ts";
import { verifyReadConditions } from "./batch-plan.ts";
import { ensureContainedDirectories, syncUniqueDirectories } from "./fs-directories.ts";
import { canonicalRoot, modesMatch, statMaybe } from "./fs-safety.ts";

export interface BatchPendingReport {
  readonly id: string;
  readonly state: BatchJournal["state"];
  readonly action: "cleanup" | "recover";
  readonly targets: readonly string[];
  readonly backups: readonly string[];
}

export interface BatchRecoveryOutcome {
  readonly id: string;
  readonly action: "recovered" | "cleaned" | "discarded";
}

export interface BatchRecoveryOptions {
  readonly journalRoot: () => string;
  readonly privateFileAccess: PrivateFileAccess;
  readonly checkpoint?: (
    point: BatchCheckpoint,
    index: number,
  ) => Effect.Effect<void, ManagedFileTransactionError>;
}

const collectBackups = (entries: readonly BatchEntry[]): readonly string[] =>
  entries.flatMap((entry) =>
    entry.before.present && entry.before.backup !== undefined ? [entry.before.backup] : [],
  );

/** Uninterruptible as a whole: a journal that outlives its staged files can never be finished. */
export const clearBatch: (
  journal: BatchJournal,
  store: BatchJournalStore,
  lock: BatchLock,
) => Effect.Effect<void, ManagedFileTransactionError> = Effect.fnUntraced(function* (journal, store, lock) {
  yield* batchIO("cleanup", () => bumpGeneration(store.dir));
  yield* batchIO("cleanup", () => removeStagingWorkspace(journal.stagingDir, store.dir));
  yield* store.finish(lock);
}, Effect.uninterruptible);

/**
 * Clear a pending batch that has nothing left to finish: it never changed a target, or its root is empty
 * now. Rolling a batch forward into an emptied root would bring back files the user deleted.
 */
export const clearAbandonedBatch: (
  root: string,
  journal: BatchJournal,
  store: BatchJournalStore,
  lock: BatchLock,
) => Effect.Effect<
  { readonly id: string; readonly action: "cleaned" | "discarded" } | undefined,
  ManagedFileTransactionError
> = Effect.fnUntraced(function* (root, journal, store, lock) {
  const staging = journal.state === "staging";
  if (!staging && (yield* batchIO("recover", () => readdir(root))).length > 0) return undefined;
  yield* clearBatch(journal, store, lock);
  return { id: journal.id, action: staging ? "cleaned" : "discarded" };
});

export const makeBatchRecovery = (options: BatchRecoveryOptions) => {
  const checkpoint = (point: BatchCheckpoint, index = -1) =>
    options.checkpoint === undefined ? Effect.void : options.checkpoint(point, index);

  const pending = Effect.fn("ManagedFileBatch.pending")(function* (
    appRoot: string,
  ): Effect.fn.Return<BatchPendingReport | null, ManagedFileTransactionError> {
    if ((yield* batchIO("inspect", () => statMaybe(appRoot))) === null) return null;
    const root = yield* batchIO("inspect", () => canonicalRoot(appRoot));
    const store = yield* openBatchJournal({
      root,
      userDataRoot: options.journalRoot(),
      createDirectory: false,
      privateFileAccess: options.privateFileAccess,
    });
    const journal = yield* store.read;
    if (journal === null) return null;
    return {
      id: journal.id,
      state: journal.state,
      action: journal.state === "staging" ? "cleanup" : "recover",
      targets: [...journal.entries.map((entry) => entry.path)].sort(),
      backups: collectBackups(journal.entries),
    };
  });

  const rollForward = Effect.fn("ManagedFileBatch.rollForward")(function* (
    root: string,
    journal: BatchJournal,
    store: BatchJournalStore,
    lock: BatchLock,
  ) {
    yield* checkpoint("recovering");
    yield* batchIO("recover", () =>
      ensureContainedDirectories(
        root,
        journal.directoryPolicy.map((dir) => dir.path),
      ),
    );
    yield* batchIO("recover", () => cleanupCrossFsTemps(root, journal));

    const applied: string[] = [];
    const actions: Array<{
      readonly entry: BatchEntry;
      readonly index: number;
      readonly step: RecoveryStep;
    }> = [];
    const conflicting: string[] = [];
    const backups = collectBackups(journal.entries);

    for (const [index, entry] of journal.entries.entries()) {
      const step = yield* batchIO("recover", () => classifyRecoveryEntry(root, journal, entry));
      if (step === "applied") applied.push(entry.path);
      else if (step === "conflict") conflicting.push(entry.path);
      else actions.push({ entry, index, step });
    }

    if (conflicting.length > 0) {
      return yield* Effect.fail(
        batchError("conflict", "recover", {
          path: conflicting[0] ?? root,
          applied,
          pending: actions.map(({ entry }) => entry.path),
          conflicting,
          backups,
        }),
      );
    }

    const landedPaths = new Set([
      ...applied,
      ...actions
        .filter((item) => item.step === "applied-needs-mode" || item.step === "linked-create")
        .map((item) => item.entry.path),
    ]);
    yield* batchIO("recover", () =>
      verifyReadConditions({
        root,
        conditions: journal.readConditions,
        skipPaths: landedPaths,
        phase: "recover",
      }),
    ).pipe(
      Effect.catchTag("ManagedFileTransactionError", (error) =>
        Effect.fail(
          batchError("conflict", "recover", {
            path: error.path || root,
            applied,
            pending: actions.map(({ entry }) => entry.path),
            conflicting: error.conflicting ?? (error.path ? [error.path] : []),
            backups,
          }),
        ),
      ),
    );

    const touchedPaths: string[] = [];
    for (const { entry, index, step } of actions) {
      const published = yield* batchIO("recover", async () => {
        const targetAbs = resolve(root, entry.path);
        if (step === "linked-create") {
          if (entry.stageFile !== undefined) {
            await unlink(join(journal.stagingDir, entry.stageFile)).catch((cause: unknown) => {
              if (!isErrnoCode(cause, "ENOENT")) throw cause;
            });
          }
          if (entry.after.present && !modesMatch(0o600, entry.after.mode)) {
            await applyTargetMode(targetAbs, entry.after.mode);
          }
          return targetAbs;
        }
        if (step === "applied-needs-mode") {
          if (entry.after.present) await applyTargetMode(targetAbs, entry.after.mode);
          return targetAbs;
        }
        return publishBatchEntry({
          root,
          batchId: journal.id,
          stagingDir: journal.stagingDir,
          entry,
          index,
          privateFileAccess: options.privateFileAccess,
          phase: "recover",
        });
      }).pipe(Effect.uninterruptible);
      touchedPaths.push(published);
      yield* checkpoint("after-recovery-mutation", index);
    }
    if (touchedPaths.length > 0) {
      yield* batchIO("recover", () => syncUniqueDirectories(touchedPaths)).pipe(Effect.uninterruptible);
    }
    yield* clearBatch(journal, store, lock);
    yield* checkpoint("recovered");
  });

  const recover = Effect.fn("ManagedFileBatch.recover")(function* (appRoot: string) {
    const root = yield* batchIO("recover", () => canonicalRoot(appRoot));
    const store = yield* openBatchJournal({
      root,
      userDataRoot: options.journalRoot(),
      createDirectory: true,
      phase: "recover",
      privateFileAccess: options.privateFileAccess,
    });
    const lock = yield* store.acquireLock("recover");
    const journal = yield* store.read;
    if (journal === null) return null;
    const abandoned = yield* clearAbandonedBatch(root, journal, store, lock);
    if (abandoned !== undefined) return abandoned;
    yield* rollForward(root, journal, store, lock);
    return { id: journal.id, action: "recovered" } satisfies BatchRecoveryOutcome;
  });

  const discard = Effect.fn("ManagedFileBatch.discard")(function* (appRoot: string) {
    const root = yield* batchIO("cleanup", () => canonicalRoot(appRoot));
    const store = yield* openBatchJournal({
      root,
      userDataRoot: options.journalRoot(),
      createDirectory: true,
      phase: "cleanup",
      privateFileAccess: options.privateFileAccess,
    });
    const lock = yield* store.acquireLock("recover");
    const journal = yield* store.read;
    if (journal === null) return null;
    yield* batchIO("cleanup", () => cleanupCrossFsTemps(root, journal)).pipe(Effect.uninterruptible);
    yield* clearBatch(journal, store, lock);
    return { id: journal.id, action: "discarded" } satisfies BatchRecoveryOutcome;
  });

  return { pending, recover, discard };
};
