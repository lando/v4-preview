import { randomUUID } from "node:crypto";
import { readdir, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { commandFailureCause, mapFailures, orDieWithRole } from "@lando/sdk/command-result";
import type { PrivateFileAccess } from "@lando/state-store/private-file-access";
import { Effect, Schema } from "effect";
import { classifyRecoveryEntry, cleanupCrossFsTemps } from "./batch-classify.ts";
import {
  type BatchCheckpoint,
  type BatchReceipt,
  buildBatchReceipt,
  publishBatchEntry,
  stagePlannedEntry,
  verifyCommitEntries,
} from "./batch-entry.ts";
import { ManagedFileTransactionError, batchError, batchIO } from "./batch-error.ts";
import {
  type BatchEntry,
  type BatchJournal,
  type BatchJournalStore,
  type BatchLock,
  openBatchJournal,
  removeStagingWorkspace,
} from "./batch-journal.ts";
import { BatchRequest, planBatch, verifyReadConditions } from "./batch-plan.ts";
import { clearAbandonedBatch, clearBatch, makeBatchRecovery } from "./batch-recovery.ts";
import {
  ensureContainedDirectories,
  ensurePrivateDirectory,
  removeEmptyDirectories,
  syncUniqueDirectories,
} from "./fs-directories.ts";
import { canonicalRoot, statMaybe } from "./fs-safety.ts";
import { removeLeftoverStages } from "./staged-create.ts";

export type { BatchCheckpoint, BatchJournal, BatchReceipt };
export { BatchRequest, ManagedFileTransactionError };

export interface BatchOptions {
  readonly journalRoot: () => string;
  readonly privateFileAccess: PrivateFileAccess;
  /** Generated files may keep recovery backups only while the transaction is pending. */
  readonly backupRetention?: "permanent" | "transaction";
  readonly checkpoint?: (point: BatchCheckpoint, index: number) => Effect.Effect<void, unknown>;
}

const stagingDirectory = (stateDir: string, id: string): string => join(stateDir, "staging", id);

const PREPARE_CHECKPOINTS = new Set<BatchCheckpoint>([
  "staging-recorded",
  "backup-created",
  "stage-created",
  "prepared",
]);

/**
 * Coupled multi-file batch coordinator:
 * - Persists a `staging` journal BEFORE creating any stage files (#3068).
 * - Stages payloads inside an owner-only workspace outside Git-visible paths.
 * - Publishes verified immutable backups via complete inodes (#3067).
 * - Persists `readConditions` so crash recovery enforces the same prerequisites.
 */
export const makeManagedFileBatches = (options: BatchOptions) => {
  const fireCheckpoint = (point: BatchCheckpoint, index = -1, phase?: "prepare" | "commit" | "recover") =>
    Effect.suspend(() => options.checkpoint?.(point, index) ?? Effect.void).pipe(
      Effect.catchCause(() =>
        Effect.fail(
          batchError("checkpoint", phase ?? (PREPARE_CHECKPOINTS.has(point) ? "prepare" : "commit")),
        ),
      ),
    );
  const recovery = makeBatchRecovery({
    journalRoot: options.journalRoot,
    privateFileAccess: options.privateFileAccess,
    ...(options.checkpoint === undefined
      ? {}
      : { checkpoint: (point, index) => fireCheckpoint(point, index, "recover") }),
  });

  const prepare = Effect.fn("ManagedFileBatch.prepare")(function* (input: BatchRequest) {
    const request = yield* Schema.decodeUnknownEffect(BatchRequest)(input).pipe(
      Effect.catchCause((cause) => Effect.failCause(commandFailureCause(cause))),
      mapFailures(() => batchError("path", "prepare")),
    );
    const root = yield* batchIO("prepare", () => canonicalRoot(request.appRoot));
    const store = yield* openBatchJournal({
      root,
      userDataRoot: options.journalRoot(),
      createDirectory: true,
      phase: "prepare",
      privateFileAccess: options.privateFileAccess,
    });
    const lock = yield* store.acquireLock("prepare");
    // They don't stand in the way, so a leftover that cannot be removed fails nothing.
    yield* Effect.ignore(removeLeftoverStages(root));
    const existing = yield* store.read;
    if (existing !== null && (yield* clearAbandonedBatch(root, existing, store, lock)) === undefined) {
      return yield* Effect.fail(
        batchError("pending-transaction", "prepare", {
          path: root,
          pending: existing.entries.map((entry) => entry.path),
        }),
      );
    }

    const planned = yield* batchIO("prepare", () => planBatch(root, request));
    const id = randomUUID();
    const stagingDir = stagingDirectory(store.dir, id);

    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        const current = yield* store.read;
        if (current?.id !== id || current.state !== "staging") return;
        yield* batchIO("cleanup", () => removeStagingWorkspace(stagingDir, store.dir));
        yield* store.finish(lock);
      }).pipe(orDieWithRole("cleanup")),
    );

    const journalBody = {
      id,
      root,
      stagingDir,
      readConditions: [...(request.readConditions ?? [])],
      directoryPolicy: [...planned.directoryPolicy],
      entries: planned.entries.map((item) => item.entry),
    };
    yield* store.stage(lock, journalBody);
    yield* fireCheckpoint("staging-recorded");
    yield* batchIO("prepare", () => ensurePrivateDirectory(stagingDir, store.dir, true));

    const runStage = (item: (typeof planned.entries)[number], index: number) =>
      stagePlannedEntry({
        root,
        stagingDir,
        entry: item.entry,
        beforeBytes: item.beforeBytes,
        afterBytes: item.afterBytes,
        index,
        privateFileAccess: options.privateFileAccess,
        backupRetention: options.backupRetention ?? "permanent",
        ...(options.checkpoint === undefined
          ? {}
          : {
              onBackup: () => Effect.runPromise(fireCheckpoint("backup-created", index)),
              onStage: () => Effect.runPromise(fireCheckpoint("stage-created", index)),
            }),
      });
    const staged =
      options.checkpoint === undefined
        ? yield* Effect.forEach(
            planned.entries,
            (item, index) => batchIO("prepare", () => runStage(item, index)).pipe(Effect.uninterruptible),
            // A bundled offline kit can contain thousands of files. Bound open
            // stage handles and wait for in-flight writes before scoped cleanup.
            { concurrency: 16 },
          )
        : yield* Effect.forEach(planned.entries, (item, index) =>
            batchIO("prepare", () => runStage(item, index)),
          );
    const backupPaths = staged.flatMap((s) => (s.backupPath === undefined ? [] : [s.backupPath]));
    if (backupPaths.length > 0) yield* batchIO("prepare", () => syncUniqueDirectories(backupPaths));
    yield* batchIO("prepare", () => syncUniqueDirectories([join(stagingDir, "_"), stagingDir]));

    yield* fireCheckpoint("prepared");
    const journal: BatchJournal = { ...journalBody, state: "staging" };
    return { journal, entriesWithBackups: staged.map((s) => s.entry), store, lock };
  });

  const publishEntries = Effect.fnUntraced(function* (
    journal: BatchJournal,
    entriesWithBackups: readonly BatchEntry[],
    madeDirectories: string[],
  ) {
    yield* fireCheckpoint("committing");
    yield* batchIO("commit", () =>
      ensureContainedDirectories(
        journal.root,
        journal.directoryPolicy.map((dir) => dir.path),
        madeDirectories,
      ),
    );

    const touchedPaths = yield* Effect.forEach(entriesWithBackups, (entry, index) =>
      batchIO("commit", () =>
        publishBatchEntry({
          root: journal.root,
          batchId: journal.id,
          stagingDir: journal.stagingDir,
          entry,
          index,
          privateFileAccess: options.privateFileAccess,
          phase: "commit",
        }),
      ).pipe(
        Effect.uninterruptible,
        Effect.tap(() => fireCheckpoint("after-mutation", index)),
      ),
    );
    if (touchedPaths.length > 0) {
      yield* batchIO("commit", () => syncUniqueDirectories(touchedPaths)).pipe(Effect.uninterruptible);
    }
  });

  /** A commit that failed before it changed a target has nothing to recover, so its staged copies go too. */
  const dropUntouched = (
    journal: BatchJournal,
    entries: readonly BatchEntry[],
    madeDirectories: readonly string[],
    store: BatchJournalStore,
    lock: BatchLock,
  ) =>
    Effect.gen(function* () {
      for (const entry of entries) {
        const step = yield* batchIO("cleanup", () =>
          classifyRecoveryEntry(journal.root, journal, entry, true),
        );
        if (step !== "pending") return;
      }
      yield* batchIO("cleanup", () => cleanupCrossFsTemps(journal.root, journal));
      yield* batchIO("cleanup", () => removeStagingWorkspace(journal.stagingDir, store.dir));
      yield* store.finish(lock);
      yield* batchIO("cleanup", () => removeEmptyDirectories(journal.root, madeDirectories));
    }).pipe(Effect.uninterruptible, Effect.ignore);

  const commit = Effect.fn("ManagedFileBatch.commit")(function* ({
    journal,
    entriesWithBackups,
    store,
    lock,
  }: Effect.Success<ReturnType<typeof prepare>>): Effect.fn.Return<
    BatchReceipt,
    ManagedFileTransactionError
  > {
    yield* batchIO("commit", () =>
      verifyReadConditions({ root: journal.root, conditions: journal.readConditions, phase: "commit" }),
    );
    yield* batchIO("commit", () => verifyCommitEntries(journal.root, entriesWithBackups));
    yield* store.beginCommit(lock, entriesWithBackups);
    const madeDirectories: string[] = [];
    yield* publishEntries(journal, entriesWithBackups, madeDirectories).pipe(
      Effect.tapError((error) =>
        // A checkpoint failure stands for a killed process, which cleans nothing up.
        error.reason === "checkpoint"
          ? Effect.void
          : dropUntouched(journal, entriesWithBackups, madeDirectories, store, lock),
      ),
    );
    yield* clearBatch(journal, store, lock);
    yield* fireCheckpoint("committed");
    const receipt = buildBatchReceipt(journal.id, entriesWithBackups);
    return options.backupRetention === "transaction" ? { ...receipt, backups: [] } : receipt;
  });

  const readJournal = Effect.fn("ManagedFileBatch.readJournal")(function* (appRoot: string) {
    const root = yield* batchIO("inspect", () => canonicalRoot(appRoot));
    const store = yield* openBatchJournal({
      root,
      userDataRoot: options.journalRoot(),
      createDirectory: false,
      privateFileAccess: options.privateFileAccess,
    });
    return yield* store.read;
  });

  /**
   * Removes the recovery state of an app root that is gone for good, named exactly as batches
   * recorded it; `false` when it had none. A journal this build cannot read stays and fails.
   */
  const retire = Effect.fn("ManagedFileBatch.retire")(function* (root: string) {
    const store = yield* openBatchJournal({
      root,
      userDataRoot: options.journalRoot(),
      createDirectory: false,
      phase: "cleanup",
      privateFileAccess: options.privateFileAccess,
    });
    if ((yield* batchIO("cleanup", () => statMaybe(store.dir))) === null) return false;
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* store.acquireLock("recover");
        yield* store.read;
        yield* batchIO("cleanup", async () => {
          for (const entry of await readdir(store.dir))
            if (join(store.dir, entry) !== store.lockPath)
              await rm(join(store.dir, entry), { recursive: true, force: true });
        });
      }),
    );
    // Releasing the lock removed its sentinel, except on Windows, which refuses to delete one in use.
    yield* batchIO("cleanup", async () => {
      if (process.platform === "win32") await rm(store.lockPath, { force: true });
      await rmdir(store.dir);
    });
    return true;
  });

  return {
    run: Effect.fn("ManagedFileBatch.run")((request: BatchRequest) =>
      Effect.scoped(prepare(request).pipe(Effect.flatMap(commit))),
    ),
    readJournal,
    recover: recovery.recover,
    discard: recovery.discard,
    retire,
    pending: recovery.pending,
  };
};
