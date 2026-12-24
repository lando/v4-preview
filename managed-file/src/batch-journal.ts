import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { mapFailures } from "@lando/sdk/command-result";
import { AbsolutePath } from "@lando/sdk/schema";
import type { StateWrite } from "@lando/sdk/services";
import { defineTransitions } from "@lando/sdk/transitions";
import { syncDirectory, writeFileAtomic } from "@lando/state-store/atomic";
import { ADVISORY_LOCK_SUFFIX, acquireAdvisoryLockAt } from "@lando/state-store/lock";
import { realpathOrDeepestExisting } from "@lando/state-store/paths";
import type { PrivateFileAccess } from "@lando/state-store/private-file-access";
import { makeStateStore } from "@lando/state-store/service";
import { Effect, Schema } from "effect";
import { ManagedFileTransactionError, batchError, batchIO, storeAwareBatchError } from "./batch-error.ts";
import { ensurePrivateDirectory } from "./fs-directories.ts";
import { isOwnerPrivateStats, statMaybe } from "./fs-safety.ts";
import { managedStateDirForRoot } from "./publish.ts";

const Digest = Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-f0-9]{64}$/u)));
const Mode = Schema.Number.pipe(
  Schema.check(Schema.isInt()),
  Schema.check(Schema.isBetween({ minimum: 0, maximum: 0o7777 })),
);
const Absent = Schema.Struct({ present: Schema.Literal(false) });

export const ExpectedBefore = Schema.Union([
  Absent,
  Schema.Struct({ present: Schema.Literal(true), digest: Digest }),
]);
export type ExpectedBefore = typeof ExpectedBefore.Type;

export const BatchReadCondition = Schema.Struct({
  path: Schema.String,
  expectedBefore: ExpectedBefore,
});
export type BatchReadCondition = typeof BatchReadCondition.Type;

const DigestFileState = Schema.Struct({ present: Schema.Literal(true), digest: Digest, mode: Mode });
const BatchFileState = Schema.Union([Absent, DigestFileState]);
export type BatchFileState = typeof BatchFileState.Type;

const BatchBefore = Schema.Union([
  Absent,
  Schema.Struct({
    present: Schema.Literal(true),
    digest: Digest,
    mode: Mode,
    backup: Schema.optionalKey(Schema.String),
  }),
]);

export const DirectoryPolicy = Schema.Struct({
  path: Schema.String,
  action: Schema.Literal("create-if-absent"),
});
export type DirectoryPolicy = typeof DirectoryPolicy.Type;

const EntryPath = {
  path: Schema.String,
  stageFile: Schema.optionalKey(Schema.String),
};
export const BatchEntry = Schema.Union([
  Schema.Struct({
    ...EntryPath,
    kind: Schema.Literals(["write", "remove"]),
    before: BatchBefore,
    after: BatchFileState,
    secret: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    ...EntryPath,
    kind: Schema.Literal("create"),
    secret: Schema.optionalKey(Schema.Literal(false)),
    before: Absent,
    after: DigestFileState,
  }),
  Schema.Struct({
    ...EntryPath,
    kind: Schema.Literal("create"),
    secret: Schema.Literal(true),
    stageFile: Schema.String,
    before: Absent,
    after: Schema.Struct({
      present: Schema.Literal(true),
      mode: Mode.check(Schema.makeFilter((mode) => (mode & ~0o700) === 0)),
      digest: Schema.optionalKey(Schema.Never),
    }),
  }),
]);
export type BatchEntry = typeof BatchEntry.Type;

export const BatchJournal = Schema.Struct({
  id: Schema.String,
  root: Schema.String,
  state: Schema.Literals(["staging", "committing"]),
  stagingDir: Schema.String,
  readConditions: Schema.Array(BatchReadCondition),
  directoryPolicy: Schema.Array(DirectoryPolicy),
  entries: Schema.Array(BatchEntry),
});
export type BatchJournal = typeof BatchJournal.Type;

export const BATCH_JOURNAL_VERSION = 3;
export const BATCH_JOURNAL_KEY = "transaction.json";
export const GENERATION_FILE = "generation";

export const batchJournalTransitions = defineTransitions<"absent" | BatchJournal["state"]>()({
  stage: { from: ["absent"], to: "staging" },
  commit: { from: ["staging"], to: "committing", settledIn: ["committing"] },
  finish: { from: ["staging", "committing"], to: "absent", settledIn: ["absent"] },
});

type BatchJournalBody = Omit<BatchJournal, "state">;
type BatchJournalCommand =
  | { readonly operation: "stage"; readonly body: BatchJournalBody }
  | { readonly operation: "commit"; readonly entries?: readonly BatchEntry[] }
  | { readonly operation: "finish" };

const commandPhase = { stage: "prepare", commit: "commit", finish: "cleanup" } as const;

class HeldBatchLock {
  #directory: string | null;
  constructor(directory: string) {
    this.#directory = directory;
  }
  holds(directory: string): boolean {
    return this.#directory === directory;
  }
  static release(lock: HeldBatchLock): void {
    lock.#directory = null;
  }
}
export type BatchLock = HeldBatchLock;

const noopAsync = async (): Promise<void> => undefined;

/** Atomically advance the volatile publication-generation token (no disk fsync barrier needed). */
export const bumpGeneration = async (stateDir: string): Promise<void> => {
  await writeFileAtomic(join(stateDir, GENERATION_FILE), `${randomUUID()}\n`, {
    mode: 0o600,
    ownerOnly: "best-effort",
    syncFile: noopAsync,
    syncDirectory: noopAsync,
  });
};

export const removeStagingWorkspace = async (stagingDir: string, stateDir: string): Promise<void> => {
  const stagingRoot = join(stateDir, "staging");
  if (!stagingDir.startsWith(`${stagingRoot}/`) && !stagingDir.startsWith(`${stagingRoot}\\`)) return;
  const rootStats = await statMaybe(stagingRoot);
  if (rootStats === null || !rootStats.isDirectory() || rootStats.isSymbolicLink()) return;
  const dirStats = await statMaybe(stagingDir);
  if (dirStats === null || !dirStats.isDirectory() || dirStats.isSymbolicLink()) return;
  await rm(stagingDir, { recursive: true, force: true });
};

export interface OpenBatchJournalInput {
  readonly root: string;
  readonly userDataRoot: string;
  readonly createDirectory?: boolean;
  readonly phase?: ManagedFileTransactionError["phase"];
  readonly privateFileAccess: PrivateFileAccess;
}

export const openBatchJournal = Effect.fnUntraced(function* (input: OpenBatchJournalInput) {
  const { root, userDataRoot, privateFileAccess } = input;
  const phase = input.phase ?? "inspect";
  const boundary = yield* batchIO(phase, () => realpathOrDeepestExisting(userDataRoot));
  const dir = managedStateDirForRoot(root, boundary);
  yield* batchIO(phase, () => ensurePrivateDirectory(dir, boundary, input.createDirectory));

  const bucket = yield* makeStateStore({ privateFileAccess })
    .open({
      root: { path: Schema.decodeUnknownSync(AbsolutePath)(dir) },
      key: BATCH_JOURNAL_KEY,
      version: BATCH_JOURNAL_VERSION,
      schema: BatchJournal,
      mode: 0o600,
      lock: "none",
      onCorrupt: "fail",
      onVersionMismatch: (_payload, fromVersion) => {
        throw batchError("journal", "inspect", {
          path: join(dir, BATCH_JOURNAL_KEY),
          detail: `Unsupported legacy transaction journal version ${fromVersion}.`,
          remediation:
            "An unfinished update from an older Lando version was found. Compare your files with any .bak backups, then resolve or discard it.",
        });
      },
    })
    .pipe(mapFailures((cause) => storeAwareBatchError("journal", phase, cause)));

  const inspectFile = Effect.gen(function* () {
    const stats = yield* batchIO("inspect", () => statMaybe(bucket.path));
    if (stats === null) return;
    if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1 || !isOwnerPrivateStats(stats)) {
      return yield* Effect.fail(batchError("journal", "inspect", { path: bucket.path }));
    }
    yield* batchIO("inspect", () => privateFileAccess.verify(bucket.path), "journal");
  });

  const read = inspectFile.pipe(
    Effect.andThen(
      bucket.get.pipe(mapFailures((cause) => storeAwareBatchError("journal", "inspect", cause, bucket.path))),
    ),
    Effect.filterOrFail(
      (journal) => journal === null || journal.root === root,
      () => batchError("journal", "inspect", { path: bucket.path }),
    ),
  );

  const lockPath = join(dir, `transaction${ADVISORY_LOCK_SUFFIX}`);
  const acquireLock = Effect.fn("ManagedFileBatch.acquireLock")(function* (phase: "prepare" | "recover") {
    yield* acquireAdvisoryLockAt(lockPath, "transaction", {
      wait: "operation",
      resource: "managed project files",
      privateFileAccess,
    }).pipe(mapFailures((cause) => storeAwareBatchError("lock", phase, cause)));
    return yield* Effect.acquireRelease(
      Effect.sync(() => new HeldBatchLock(dir)),
      (held) => Effect.sync(() => HeldBatchLock.release(held)),
    );
  });

  const write = Effect.fn("ManagedFileBatch.writeJournal")(function* (
    lock: BatchLock,
    command: BatchJournalCommand,
  ) {
    const phase = commandPhase[command.operation];
    if (!lock.holds(dir)) return yield* Effect.fail(batchError("lock", phase, { path: bucket.path }));
    yield* inspectFile;
    const removed = yield* bucket
      .mutate((previous): Effect.Effect<StateWrite<BatchJournal, boolean>, ManagedFileTransactionError> => {
        if (previous !== null && previous.root !== root) {
          return Effect.fail(batchError("journal", "inspect", { path: bucket.path }));
        }
        const verdict = batchJournalTransitions.step(command.operation, previous?.state ?? "absent");
        switch (verdict._tag) {
          case "Settled":
            return Effect.succeed({ _tag: "Keep", result: false });
          case "Illegal":
            return Effect.fail(batchError("journal", phase, { path: bucket.path }));
          case "Advance": {
            if (verdict.to === "absent") return Effect.succeed({ _tag: "Remove", result: true });
            const base = command.operation === "stage" ? command.body : previous;
            if (base === null || base.root !== root) {
              return Effect.fail(batchError("journal", phase, { path: bucket.path }));
            }
            const entries =
              command.operation === "commit" && command.entries !== undefined
                ? command.entries
                : base.entries;
            return Effect.succeed({
              _tag: "Set",
              value: { ...base, entries, state: verdict.to },
              result: false,
            });
          }
          default: {
            const unreachable: never = verdict;
            return unreachable;
          }
        }
      })
      .pipe(
        mapFailures((error) =>
          error instanceof ManagedFileTransactionError
            ? error
            : storeAwareBatchError(
                "journal",
                "operation" in error && error.operation === "get" ? "inspect" : phase,
                error,
                bucket.path,
              ),
        ),
      );
    if (removed) yield* batchIO("cleanup", () => syncDirectory(dir));
  }, Effect.uninterruptible);

  return {
    dir,
    path: bucket.path,
    lockPath,
    read,
    acquireLock,
    stage: (lock: BatchLock, body: BatchJournalBody) => write(lock, { operation: "stage", body }),
    beginCommit: (lock: BatchLock, entries?: readonly BatchEntry[]) =>
      write(lock, entries === undefined ? { operation: "commit" } : { operation: "commit", entries }),
    finish: (lock: BatchLock) => write(lock, { operation: "finish" }),
  };
});

export type BatchJournalStore = Effect.Success<ReturnType<typeof openBatchJournal>>;
