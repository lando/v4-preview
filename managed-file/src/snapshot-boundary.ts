import { readFile, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isErrnoCode } from "@lando/sdk/errors";
import { realpathOrDeepestExisting } from "@lando/state-store/paths";
import type { PrivateFileAccess } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { type ManagedFileTransactionError, batchError, batchIO } from "./batch-error.ts";
import { BATCH_JOURNAL_KEY, GENERATION_FILE, openBatchJournal } from "./batch-journal.ts";
import { type BatchPendingReport, makeBatchRecovery } from "./batch-recovery.ts";
import { statMaybe } from "./fs-safety.ts";
import { managedStateDirForRoot } from "./publish.ts";

/** @public Core's declaration emit names the pending report returned by this boundary. */
export type { BatchPendingReport } from "./batch-recovery.ts";

export interface SnapshotBoundaryOptions {
  readonly journalRoot: () => string;
  readonly privateFileAccess: PrivateFileAccess;
}

export interface SnapshotToken {
  readonly root: string | null;
  readonly stateDir: string | null;
  readonly generation: string | null;
}

/** Read the 37-byte generation UUID token sequentially after journal observation. */
const readGenerationToken = async (stateDir: string): Promise<string | null> => {
  try {
    return (await readFile(join(stateDir, GENERATION_FILE), "utf8")).trim();
  } catch (cause) {
    if (isErrnoCode(cause, "ENOENT")) return null;
    throw cause;
  }
};

const assertContainedStateDirs = async (stateDir: string): Promise<void> => {
  const parentStats = await statMaybe(dirname(stateDir));
  if (parentStats !== null && (!parentStats.isDirectory() || parentStats.isSymbolicLink())) {
    throw batchError("journal", "inspect", { path: dirname(stateDir) });
  }
  const dirStats = await statMaybe(stateDir);
  if (dirStats !== null && (!dirStats.isDirectory() || dirStats.isSymbolicLink())) {
    throw batchError("journal", "inspect", { path: stateDir });
  }
};

/**
 * Fast private Landofile snapshot boundary:
 * - Clean reads run in one async hop validating state-dir containment, probing
 *   `transaction.json`, and sampling `generation` sequentially AFTER journal observation.
 * - Brackets multi-layer reads with generation stamps so any coupled batch that
 *   starts AND commits mid-read is caught and retried.
 * - Read-only checks never lock or mutate; mutating checks recover cleanly.
 */
export const makeSnapshotBoundary = (options: SnapshotBoundaryOptions) => {
  const recovery = makeBatchRecovery({
    journalRoot: options.journalRoot,
    privateFileAccess: options.privateFileAccess,
  });

  let cachedRawRoot: string | undefined;
  let cachedBoundary: string | undefined;

  const resolveBoundary = async (): Promise<string> => {
    const raw = options.journalRoot();
    if (cachedRawRoot === raw && cachedBoundary !== undefined) return cachedBoundary;
    const resolved = await realpathOrDeepestExisting(raw);
    cachedRawRoot = raw;
    cachedBoundary = resolved;
    return resolved;
  };

  const inspectActiveJournal = Effect.fnUntraced(function* (
    root: string,
    mode: "read-only" | "recover",
  ): Effect.fn.Return<void, ManagedFileTransactionError> {
    const store = yield* openBatchJournal({
      root,
      userDataRoot: options.journalRoot(),
      createDirectory: false,
      privateFileAccess: options.privateFileAccess,
    });
    const journal = yield* store.read;
    if (journal === null) return;
    if (journal.state === "staging") {
      if (mode === "read-only") return;
      yield* Effect.scoped(recovery.recover(root)).pipe(Effect.asVoid);
      return;
    }
    if (mode === "read-only") {
      return yield* Effect.fail(
        batchError("pending-transaction", "inspect", {
          path: root,
          pending: journal.entries.map((entry) => entry.path),
          backups: journal.entries.flatMap((entry) =>
            entry.before.present && entry.before.backup !== undefined ? [entry.before.backup] : [],
          ),
        }),
      );
    }
    yield* Effect.scoped(recovery.recover(root)).pipe(Effect.asVoid);
  });

  const beginRead = Effect.fnUntraced(function* (
    appRoot: string,
    mode: "read-only" | "recover" = "read-only",
  ): Effect.fn.Return<SnapshotToken, ManagedFileTransactionError> {
    const probe = yield* batchIO("inspect", async () => {
      let root: string;
      try {
        root = await realpath(appRoot);
      } catch (cause) {
        if (isErrnoCode(cause, "ENOENT")) return null;
        throw cause;
      }
      const boundary = await resolveBoundary();
      const stateDir = managedStateDirForRoot(root, boundary);
      await assertContainedStateDirs(stateDir);
      // Observe journal FIRST, then sample generation sequentially AFTER confirming absence.
      const journalStats = await statMaybe(join(stateDir, BATCH_JOURNAL_KEY));
      if (journalStats !== null) {
        return { root, stateDir, hasJournal: true as const, generation: null };
      }
      const generation = await readGenerationToken(stateDir);
      return { root, stateDir, hasJournal: false as const, generation };
    });
    if (probe === null) return { root: null, stateDir: null, generation: null };
    if (!probe.hasJournal) {
      return { root: probe.root, stateDir: probe.stateDir, generation: probe.generation };
    }
    yield* inspectActiveJournal(probe.root, mode);
    const generation = yield* batchIO("inspect", () => readGenerationToken(probe.stateDir));
    return { root: probe.root, stateDir: probe.stateDir, generation };
  });

  const endRead = Effect.fnUntraced(function* (
    token: SnapshotToken,
  ): Effect.fn.Return<{ readonly consistent: boolean }, ManagedFileTransactionError> {
    if (token.root === null || token.stateDir === null) return { consistent: true };
    const stateDir = token.stateDir;
    const hasJournal = yield* batchIO("inspect", async () => {
      await assertContainedStateDirs(stateDir);
      return (await statMaybe(join(stateDir, BATCH_JOURNAL_KEY))) !== null;
    });
    if (hasJournal) {
      const store = yield* openBatchJournal({
        root: token.root,
        userDataRoot: options.journalRoot(),
        createDirectory: false,
        privateFileAccess: options.privateFileAccess,
      });
      const journal = yield* store.read;
      if (journal !== null && journal.state === "committing") return { consistent: false };
    }
    // Sample generation strictly AFTER confirming no active committing journal.
    const generation = yield* batchIO("inspect", () => readGenerationToken(stateDir));
    return { consistent: generation === token.generation };
  });

  const assertReadable = (appRoot: string): Effect.Effect<void, ManagedFileTransactionError> =>
    beginRead(appRoot, "read-only").pipe(Effect.asVoid);

  const ensureConsistent = (appRoot: string): Effect.Effect<void, ManagedFileTransactionError> =>
    beginRead(appRoot, "recover").pipe(Effect.asVoid);

  const pending = (appRoot: string): Effect.Effect<BatchPendingReport | null, ManagedFileTransactionError> =>
    recovery.pending(appRoot);

  /** Bracket a multi-layer read with generation checks, retrying once if a batch commits mid-read. */
  const withConsistentRead = Effect.fnUntraced(function* <A, E, R>(
    appRoot: string,
    mode: "read-only" | "recover",
    read: () => Effect.Effect<A, E, R>,
  ): Effect.fn.Return<A, E | ManagedFileTransactionError, R> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = yield* beginRead(appRoot, mode);
      const value = yield* read();
      const check = yield* endRead(token);
      if (check.consistent) return value;
    }
    return yield* Effect.fail(
      batchError("conflict", "inspect", {
        path: appRoot,
        remediation: "Configuration files were updated concurrently while being read. Retry the command.",
      }),
    );
  });

  return {
    beginRead,
    endRead,
    assertReadable,
    ensureConsistent,
    pending,
    withConsistentRead,
  };
};

export type SnapshotBoundary = ReturnType<typeof makeSnapshotBoundary>;
