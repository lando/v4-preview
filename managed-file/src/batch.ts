import { randomUUID } from "node:crypto";
import { lstat, readdir, rm, rmdir } from "node:fs/promises";
import { join, sep } from "node:path";
import { commandFailureCause, mapFailures, orDieWithRole } from "@lando/sdk/command-result";
import type { PrivateFileAccess } from "@lando/state-store/private-file-access";
import { Effect, Schema } from "effect";
import { classifyRecoveryEntry, cleanupCrossFsTemps } from "./batch-classify.ts";
import {
  type BatchCheckpoint,
  type BatchReceipt,
  type PreparedBatch,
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
  bumpGeneration,
  openBatchJournal,
  removeStagingWorkspace,
} from "./batch-journal.ts";
import { BatchRequest, matchesEmptyCreateIntent, planBatch, verifyReadConditions } from "./batch-plan.ts";
import { makeBatchRecovery } from "./batch-recovery.ts";
import {
  ensureContainedDirectories,
  ensurePrivateDirectory,
  removeEmptyDirectories,
  syncUniqueDirectories,
} from "./fs-directories.ts";
import { canonicalRoot, statMaybe } from "./fs-safety.ts";

export type { BatchCheckpoint, BatchJournal, BatchReceipt, PreparedBatch };
export { BatchRequest, ManagedFileTransactionError };

export type BatchPhase =
  | "batch-plan"
  | "batch-staging"
  | "batch-verification"
  | "batch-publication"
  | "batch-cleanup";

export interface BatchOptions {
  readonly journalRoot: () => string;
  readonly privateFileAccess: PrivateFileAccess;
  /** Generated files may keep recovery backups only while the transaction is pending. */
  readonly backupRetention?: "permanent" | "transaction";
  readonly parallelCreateTail?: string;
  /** Start (no duration) or successful completion; independent of checkpoints. */
  readonly observePhase?: (phase: BatchPhase, elapsedMs?: number) => void;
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
  const observe = (phase: BatchPhase, elapsedMs?: number) => {
    try {
      options.observePhase?.(phase, elapsedMs);
    } catch {
      // A reporting failure must never become a transaction failure.
    }
  };
  const beginPhase = (phase: BatchPhase) => {
    if (options.observePhase === undefined) return () => {};
    const started = performance.now();
    observe(phase);
    return () => observe(phase, Math.max(0, Math.round(performance.now() - started)));
  };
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

  const leases = new WeakMap<
    PreparedBatch,
    {
      readonly journal: BatchJournal;
      readonly entriesWithBackups: readonly BatchEntry[];
      readonly store: BatchJournalStore;
      readonly lock: BatchLock;
    }
  >();

  const prepare = Effect.fn("ManagedFileBatch.prepare")(function* (input: BatchRequest) {
    const finishPlan = beginPhase("batch-plan");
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
    const existing = yield* store.read;
    if (existing !== null) {
      if (existing.state === "staging") {
        yield* batchIO("cleanup", () => removeStagingWorkspace(existing.stagingDir, store.dir));
        yield* store.finish(lock);
      } else {
        return yield* Effect.fail(
          batchError("pending-transaction", "prepare", {
            path: root,
            pending: existing.entries.map((entry) => entry.path),
          }),
        );
      }
    }

    const planned = yield* batchIO("prepare", () => planBatch(root, request));
    finishPlan();
    const finishStaging = beginPhase("batch-staging");
    const id = randomUUID();
    const stagingDir = stagingDirectory(store.dir, id);
    const prepared: PreparedBatch = Object.freeze({ id, journalPath: store.path });
    let committed = false;

    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        leases.delete(prepared);
        if (committed) return;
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

    leases.set(prepared, {
      journal: { ...journalBody, state: "staging" },
      entriesWithBackups: staged.map((s) => s.entry),
      store,
      lock,
    });
    yield* fireCheckpoint("prepared");
    finishStaging();
    return {
      prepared,
      markCommitted: () => {
        committed = true;
      },
    };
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

    const publish = (entry: BatchEntry, index: number) =>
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
      );

    const prefix = options.parallelCreateTail;
    const inTail = (entry: BatchEntry) =>
      entry.kind === "create" && prefix !== undefined && entry.path.startsWith(`${prefix}${sep}`);
    const tailStart =
      options.checkpoint === undefined && journal.readConditions.length === 0
        ? entriesWithBackups.findIndex(inTail)
        : -1;
    const parallel = tailStart !== -1 && entriesWithBackups.slice(tailStart).every(inTail);
    const ordered = parallel ? entriesWithBackups.slice(0, tailStart) : entriesWithBackups;
    const touchedPaths = yield* Effect.forEach(ordered, publish);
    if (parallel) {
      // Every tail entry is an independent, no-replace create. Journal indices
      // stay fixed and in-flight publications drain before the lock is released.
      const published = yield* Effect.forEach(
        entriesWithBackups.slice(tailStart),
        (entry, index) => publish(entry, tailStart + index),
        { concurrency: 8 },
      );
      touchedPaths.push(...published);
    }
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

  const commitPrepared = Effect.fn("ManagedFileBatch.commit")(function* (
    prepared: PreparedBatch,
    onCommitted?: () => void,
  ): Effect.fn.Return<BatchReceipt, ManagedFileTransactionError> {
    const lease = leases.get(prepared);
    if (lease === undefined) return yield* Effect.fail(batchError("journal", "commit"));
    leases.delete(prepared);
    const { journal, entriesWithBackups, store, lock } = lease;

    const finishVerification = beginPhase("batch-verification");
    yield* batchIO("commit", () =>
      verifyReadConditions({ root: journal.root, conditions: journal.readConditions, phase: "commit" }),
    );
    yield* batchIO("commit", () => verifyCommitEntries(journal.root, entriesWithBackups));
    finishVerification();
    const finishPublication = beginPhase("batch-publication");
    yield* store.beginCommit(lock, entriesWithBackups);
    onCommitted?.();
    const madeDirectories: string[] = [];
    yield* publishEntries(journal, entriesWithBackups, madeDirectories).pipe(
      Effect.tapError((error) =>
        // A checkpoint failure stands for a killed process, which cleans nothing up.
        error.reason === "checkpoint"
          ? Effect.void
          : dropUntouched(journal, entriesWithBackups, madeDirectories, store, lock),
      ),
    );
    finishPublication();
    const finishCleanup = beginPhase("batch-cleanup");
    yield* batchIO("cleanup", () => bumpGeneration(store.dir)).pipe(Effect.uninterruptible);
    yield* batchIO("cleanup", () => removeStagingWorkspace(journal.stagingDir, store.dir)).pipe(
      Effect.uninterruptible,
    );
    yield* store.finish(lock);
    yield* fireCheckpoint("committed");
    finishCleanup();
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

  /** A pending journal belongs to this exact create plan and private staging directory. */
  const matchesEmptyCreate = Effect.fnUntraced(function* (journal: BatchJournal, request: BatchRequest) {
    if (!/^[0-9a-f-]{36}$/u.test(journal.id) || !matchesEmptyCreateIntent(journal, request)) return false;
    const store = yield* openBatchJournal({
      root: request.appRoot,
      userDataRoot: options.journalRoot(),
      createDirectory: false,
      privateFileAccess: options.privateFileAccess,
    });
    return journal.stagingDir === stagingDirectory(store.dir, journal.id);
  });

  const restartEmptyCreate = Effect.fnUntraced(function* (
    request: BatchRequest,
    created: { readonly dev: bigint; readonly ino: bigint },
  ) {
    const root = yield* batchIO("cleanup", () => canonicalRoot(request.appRoot));
    if (root !== request.appRoot) return yield* Effect.fail(batchError("path", "cleanup", { path: root }));
    const store = yield* openBatchJournal({
      root,
      userDataRoot: options.journalRoot(),
      createDirectory: false,
      phase: "cleanup",
      privateFileAccess: options.privateFileAccess,
    });
    if ((yield* store.read) === null) return;
    const lock = yield* store.acquireLock("recover");
    const journal = yield* store.read;
    if (journal === null || journal.state === "staging") return;
    if (!(yield* matchesEmptyCreate(journal, request)))
      return yield* Effect.fail(batchError("pending-transaction", "cleanup", { path: root }));
    yield* batchIO("cleanup", async () => {
      const current = await lstat(root, { bigint: true });
      if (
        !current.isDirectory() ||
        current.dev !== created.dev ||
        current.ino !== created.ino ||
        (await canonicalRoot(root)) !== root ||
        (await readdir(root)).length !== 0
      )
        throw batchError("conflict", "cleanup", { path: root });
    });
    // An empty root has no partial targets to recover or remove.
    // Only the exact matching private transaction is replaced.
    yield* batchIO("cleanup", () => bumpGeneration(store.dir)).pipe(Effect.uninterruptible);
    yield* batchIO("cleanup", () => removeStagingWorkspace(journal.stagingDir, store.dir)).pipe(
      Effect.uninterruptible,
    );
    yield* store.finish(lock);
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
    prepare: (request: BatchRequest) => prepare(request).pipe(Effect.map(({ prepared }) => prepared)),
    commit: (prepared: PreparedBatch) => commitPrepared(prepared),
    run: Effect.fn("ManagedFileBatch.run")((request: BatchRequest) =>
      Effect.scoped(
        prepare(request).pipe(Effect.flatMap((p) => commitPrepared(p.prepared, p.markCommitted))),
      ),
    ),
    readJournal,
    matchesEmptyCreate,
    restartEmptyCreate,
    recover: recovery.recover,
    discard: recovery.discard,
    retire,
    pending: recovery.pending,
  };
};
