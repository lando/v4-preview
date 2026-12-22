import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  AnonymousCreateError,
  publishAnonymousFile,
  publishProtectedRoot,
} from "@lando/managed-file/anonymous-create";
import { isPathWithin } from "@lando/paths";
import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { StateStoreError, TemplateRunStateError } from "@lando/sdk/errors";
import { AbsolutePath, appIdentityKey } from "@lando/sdk/schema";
import { FileSystem, PathsService, StateStore, type StateWrite } from "@lando/sdk/services";
import { resolveStatePath } from "@lando/state-store/paths";
import { Effect, Result, Schema, SynchronizedRef } from "effect";
import {
  HeldAppLockKeys,
  canonicalAppRoot,
  canonicalMissingAppRoot,
  withAppMutationLock,
} from "../operations/app-mutation-lock.ts";
import {
  captureLockedTemplateCheckpoint,
  listLockedTemplateCheckpoint,
  readLockedExportCheckpoint,
  readLockedTemplateCheckpoint,
} from "./checkpoint.ts";
import {
  type Change,
  type Checkpoint,
  type EffectAction,
  type EffectReceipt,
  type ProtectedCreateIntent,
  type RunInputs,
  type RunRequest,
  type RunStart,
  type RunVersion,
  TEMPLATE_RUN_JOURNAL_VERSION,
  TemplateRunJournal,
  heldPublicationError,
  isExportDocument,
  isExportEmptyDirectory,
  newRun,
  planNext,
  planReceipt,
  runError,
  sameVersion,
  templateRunTransitions,
} from "./journal-state.ts";
import { linuxManagedExportWriter } from "./linux-managed-export.ts";
import { ManagedCheckpointWriter } from "./managed-export.ts";

const journalNamespace = "template-runs";
const journalFile = "journal.json";
const inventoryLimit = 50;

const openJournal = Effect.fnUntraced(function* (key: string) {
  const paths = yield* PathsService;
  const store = yield* StateStore;
  const directory = yield* resolveStatePath("userData", journalNamespace, key, "template-run", paths.roots);
  return yield* store.open({
    root: { path: AbsolutePath.make(directory.file) },
    key: journalFile,
    schema: TemplateRunJournal,
    version: TEMPLATE_RUN_JOURNAL_VERSION,
    mode: 0o600,
    lock: "advisory",
    onCorrupt: "fail",
    onVersionMismatch: () => {
      throw new Error("No older template journal version is supported.");
    },
  });
});

type JournalBucket = Effect.Success<ReturnType<typeof openJournal>>;
// Schema and JSON diagnostics can contain arbitrary journal payloads.
const journalFailure = (error: StateStoreError): StateStoreError => {
  if (error.reason !== "decode" && error.reason !== "version") return error;
  return new StateStoreError({
    reason: error.reason,
    operation: error.operation,
    path: error.path,
    storedVersion: error.storedVersion,
    supportedVersion: error.supportedVersion,
    remediation:
      error.operation === "set"
        ? "Correct the template journal transition or receipt and retry."
        : "Inspect the template journal at the reported path or restore a known-good copy before attempting recovery.",
  });
};

type InventoryEntry =
  | {
      readonly kind: "run";
      readonly path: string;
      readonly destination: AbsolutePath;
      readonly phase: TemplateRunJournal["state"]["phase"];
      readonly completedSteps: number;
      readonly totalSteps: number;
      readonly recordedNotRestoredPaths?: number;
      readonly publicationHeld?: true;
      readonly hasInitialCheckpoint?: true;
      readonly exportEligible?: true;
    }
  | { readonly kind: "unreadable"; readonly path: string; readonly reason: string };

const statIfPresent = (fileSystem: typeof FileSystem.Service, path: string) =>
  fileSystem.lstat(path).pipe(Effect.catchTag("FileNotFoundError", () => Effect.succeed(null)));

const inspectJournal = Effect.fnUntraced(function* (root: string, key: string) {
  const fileSystem = yield* FileSystem;
  const directory = join(root, key);
  const directoryStat = yield* statIfPresent(fileSystem, directory);
  const path = join(directory, journalFile);
  if (directoryStat === null) return null;
  if (!directoryStat.isDirectory || directoryStat.isSymbolicLink === true)
    return { kind: "unreadable", path, reason: "The run directory is not a regular directory." } as const;

  const file = yield* statIfPresent(fileSystem, path);
  // A directory may have a checkpoint and no journal yet (or after cleanup).
  if (file === null) return null;
  if (!file.isFile || file.isSymbolicLink === true || (file.nlink ?? 1) > 1)
    return { kind: "unreadable", path, reason: "The journal is linked or is not a regular file." } as const;

  const bucket = yield* openJournal(key);
  const record = yield* bucket.get;
  if (record === null) return null;
  if (appIdentityKey("owner", record.destination) !== key)
    return { kind: "unreadable", path, reason: "The journal belongs to another destination." } as const;

  const recordedNotRestoredPaths = new Set(record.notRestored).size;
  return {
    kind: "run",
    path,
    destination: record.destination,
    phase: record.state.phase,
    completedSteps: record.state.phase === "export-completed" ? record.steps.length : record.completed.length,
    totalSteps: record.steps.length,
    ...(recordedNotRestoredPaths === 0 ? {} : { recordedNotRestoredPaths }),
    ...(record.initial === undefined ? {} : { hasInitialCheckpoint: true as const }),
    ...(record.initial?.exportScope?.approvedFiles === undefined ? {} : { exportEligible: true as const }),
    ...(record.publication === undefined ? {} : { publicationHeld: true as const }),
  } as const;
});

const inventoryDirectory = Effect.fnUntraced(function* () {
  const paths = yield* PathsService;
  const fileSystem = yield* FileSystem;
  const { file } = yield* resolveStatePath(
    "userData",
    undefined,
    journalNamespace,
    "template-run-inventory",
    paths.roots,
  );
  const stat = yield* statIfPresent(fileSystem, file);
  if (stat === null) return { root: file, keys: [] };
  if (!stat.isDirectory || stat.isSymbolicLink === true) return null;
  const names = yield* fileSystem.readDir(file);
  return { root: file, keys: names.filter((name) => /^[0-9a-f]{64}$/u.test(name)).sort() };
});

/** Report only the journal at each owner key: no snapshots, target probes, locks, or repairs. */
export const readTemplateRunInventory = Effect.fn("TemplateRun.readInventory")(function* () {
  const exportWriter =
    ((yield* ManagedCheckpointWriter) ?? (yield* linuxManagedExportWriter())) === undefined
      ? ("unavailable" as const)
      : ("unverified" as const);
  const paths = yield* PathsService;
  const directory = yield* inventoryDirectory().pipe(Effect.result);
  if (Result.isFailure(directory) || directory.success === null)
    return {
      entries: [],
      exportWriter,
      unreadableRoot: join(paths.roots.userDataRoot, journalNamespace),
      truncated: false,
      limit: inventoryLimit,
    };

  const { root, keys } = directory.success;
  const entries: InventoryEntry[] = [];
  for (const key of keys.slice(0, inventoryLimit)) {
    const entry = yield* inspectJournal(root, key).pipe(Effect.result);
    if (Result.isFailure(entry)) {
      const error = entry.failure;
      const reason =
        error instanceof StateStoreError && (error.reason === "version" || error.reason === "newer-version")
          ? "This Lando version cannot read the journal version."
          : error instanceof StateStoreError && error.reason === "decode"
            ? "The journal could not be decoded."
            : "The journal could not be inspected.";
      entries.push({ kind: "unreadable", path: join(root, key, journalFile), reason });
    } else if (entry.success !== null) entries.push(entry.success);
  }
  return {
    entries,
    exportWriter,
    unreadableRoot: null,
    truncated: keys.length > inventoryLimit,
    limit: inventoryLimit,
  };
});

/** Check a planned destination without creating it or acquiring a mutation lock. */
export const assertNoTemplateRun = Effect.fn("TemplateRun.assertNoRun")(function* (destination: string) {
  const canonical = AbsolutePath.make(yield* canonicalMissingAppRoot(destination));
  const bucket = yield* openJournal(appIdentityKey("owner", canonical));
  const run = yield* bucket.get.pipe(mapFailures(journalFailure));
  if (run?.publication !== undefined) return yield* heldPublicationError(canonical);
  if (run !== null && run.state.phase !== "captured" && run.state.phase !== "export-completed")
    return yield* new TemplateRunStateError({
      destination: canonical,
      message: "An unfinished template run owns this destination.",
      remediation: "Preserve the project and its journal, or choose another empty destination.",
    });
});

async function observeProtectedLeaf(
  destination: string,
  intent: ProtectedCreateIntent,
): Promise<"unknown" | "missing" | "present" | "matches-receipt"> {
  if (process.platform !== "linux" || process.getuid === undefined) return "unknown";
  try {
    const directory = await open(destination, constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const held = await directory.stat({ bigint: true });
      if (String(held.dev) !== intent.rootDevice || String(held.ino) !== intent.rootInode) return "unknown";
      const anchor = `/proc/self/fd/${directory.fd}`;
      const projected = await lstat(`${anchor}/.`, { bigint: true });
      if (projected.dev !== held.dev || projected.ino !== held.ino) return "unknown";
      const leaf = await lstat(`${anchor}/${intent.leaf}`, { bigint: true }).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      });
      const current = await lstat(destination, { bigint: true });
      if (!current.isDirectory() || current.dev !== held.dev || current.ino !== held.ino) return "unknown";
      if (leaf === undefined) return "missing";
      return leaf.isFile() &&
        String(leaf.dev) === intent.device &&
        String(leaf.ino) === intent.inode &&
        leaf.uid === BigInt(process.getuid()) &&
        leaf.nlink === 1n &&
        (leaf.mode & 0o7777n) === 0o600n
        ? "matches-receipt"
        : "present";
    } finally {
      await directory.close();
    }
  } catch {
    return "unknown";
  }
}

/** Private fixture observation. A matching receipt establishes no retry or cleanup authority. */
export const inspectProtectedTemplateRun = Effect.fnUntraced(
  function* (destination: string) {
    const canonical = AbsolutePath.make(yield* canonicalMissingAppRoot(destination));
    if (canonical !== destination) return { status: "unknown" } as const;
    const bucket = yield* openJournal(appIdentityKey("owner", canonical));
    const read = bucket.get.pipe(mapFailures(journalFailure));
    const record = yield* read;
    if (record === null || record.destination !== canonical || record.protectedStart === undefined)
      return { status: "unknown" } as const;
    const intent =
      record.protectedCompletion ??
      (record.state.phase === "running" ? record.state.protectedCreate : undefined);
    const observed =
      intent === undefined ? "unknown" : yield* Effect.promise(() => observeProtectedLeaf(canonical, intent));
    const current = yield* read;
    if (current === null || !sameVersion(record, current)) return { status: "unknown" } as const;
    if (record.protectedCompletion !== undefined)
      return observed === "matches-receipt"
        ? ({ status: "settled", output: "receipt-matches-observation" } as const)
        : ({ status: "unknown" } as const);
    return {
      status: "held",
      output: observed === "matches-receipt" ? "present" : observed,
    } as const;
  },
  Effect.catch(() => Effect.succeed({ status: "unknown" } as const)),
);

interface ReceiptToken extends RunVersion {
  readonly action: EffectAction["kind"];
}

type Review = Exclude<ReturnType<typeof planNext>, TemplateRunStateError>["action"];
type NextAction = Exclude<Review, EffectAction> | (EffectAction & { readonly token: ReceiptToken });
type ResumeRequest = Extract<RunRequest, { readonly kind: "resume" }>;
type LockedRequest =
  | Exclude<RunRequest, ResumeRequest>
  | (Omit<ResumeRequest, "checkpoint"> & {
      readonly checkpoint?: symbol;
    });

type Session =
  | { readonly kind: "open" }
  | { readonly kind: "claimed"; readonly token: ReceiptToken }
  | { readonly kind: "closed" };

const needsReceipt = (action: Review): action is EffectAction =>
  action.kind === "execute-step" ||
  action.kind === "restore-step" ||
  action.kind === "restore-run" ||
  action.kind === "cleanup";

/** A claimed action is scoped to this handle and can be settled once. */
class LockedTemplateRun {
  private protectedStartRunId?: string;
  private protectedRootBound = false;
  private observation:
    | {
        readonly action: "checkpoint";
        readonly version: RunVersion;
        readonly step: string;
        readonly capture?: {
          readonly ticket: symbol;
          readonly value: Checkpoint;
        };
      }
    | { readonly action: "restore-step" | "restore-run"; readonly version: RunVersion }
    | undefined;

  private constructor(
    readonly destination: AbsolutePath,
    private readonly bucket: JournalBucket,
    private readonly session: SynchronizedRef.SynchronizedRef<Session>,
  ) {}

  static use<A, E, R>(
    destination: AbsolutePath,
    bucket: JournalBucket,
    body: (journal: LockedTemplateRun) => Effect.Effect<A, E, R>,
  ) {
    return Effect.scoped(
      Effect.gen(function* () {
        const session = yield* SynchronizedRef.make<Session>({ kind: "open" });
        yield* Effect.addFinalizer(() => SynchronizedRef.set(session, { kind: "closed" }));
        return yield* body(new LockedTemplateRun(destination, bucket, session));
      }),
    );
  }

  private write(expected: RunVersion | null, change: Change) {
    return this.bucket
      .mutate((current): Effect.Effect<StateWrite<TemplateRunJournal, void>, TemplateRunStateError> => {
        if (
          expected === null
            ? current !== null
            : current === null || current.destination !== this.destination || !sameVersion(current, expected)
        ) {
          return Effect.fail(
            runError(this.destination, "The template journal changed before the action was recorded."),
          );
        }
        const verdict = templateRunTransitions.step(change.operation, current?.state.phase ?? "absent");
        if (verdict._tag !== "Advance" || verdict.to !== (change.next?.state.phase ?? "absent"))
          return Effect.fail(runError(this.destination, "The template run cannot make this transition."));
        return Effect.succeed(
          change.next === null
            ? { _tag: "Remove", result: undefined }
            : { _tag: "Set", value: change.next, result: undefined },
        );
      })
      .pipe(mapFailures((error) => (error instanceof StateStoreError ? journalFailure(error) : error)));
  }

  get read() {
    return Effect.gen({ self: this }, function* () {
      if ((yield* SynchronizedRef.get(this.session)).kind === "closed")
        return yield* Effect.fail(runError(this.destination, "The destination lock has been released."));
      const record = yield* this.bucket.get.pipe(mapFailures(journalFailure));
      if (record !== null && record.destination !== this.destination)
        return yield* Effect.fail(runError(this.destination, "The journal belongs to another destination."));
      return record;
    });
  }

  start(input: RunStart) {
    return this.startRun(input);
  }

  startProtected(input: RunStart) {
    return this.startRun(input, "files-v1");
  }

  private startRun(input: RunStart, protectedStart?: "files-v1") {
    return SynchronizedRef.modifyEffect(this.session, (session) =>
      Effect.gen({ self: this }, function* () {
        if (session.kind !== "open")
          return yield* Effect.fail(
            runError(this.destination, "The journal cannot start a run in this session."),
          );
        const record = {
          ...newRun(this.destination, crypto.randomUUID(), input),
          ...(protectedStart === undefined ? {} : { protectedStart }),
        };
        yield* this.write(null, { operation: "start", next: record });
        if (protectedStart !== undefined) this.protectedStartRunId = record.runId;
        return [record, session] as const;
      }),
    );
  }

  /** A recovery refusal is a read. A claimed effect is returned only after its intent is durable. */
  next(request: LockedRequest) {
    return SynchronizedRef.modifyEffect<Session, NextAction, StateStoreError | TemplateRunStateError, never>(
      this.session,
      (session) =>
        Effect.gen({ self: this }, function* () {
          if (session.kind !== "open")
            return yield* Effect.fail(
              runError(this.destination, "The journal cannot issue another action in this session."),
            );
          const ticket = request.kind === "resume" ? request.checkpoint : undefined;
          const observation = this.observation;
          const checkpoint =
            observation?.action === "checkpoint" &&
            observation.capture !== undefined &&
            observation.capture.ticket === ticket
              ? { observed: observation.version, step: observation.step, value: observation.capture.value }
              : undefined;
          if (ticket !== undefined && checkpoint === undefined)
            return yield* Effect.fail(
              runError(this.destination, "This checkpoint was captured outside the current journal session."),
            );
          const current = yield* this.read;
          // Locked checkpoint inspection always reports unverified recovery until
          // Lando can establish path ownership. Leave the planner's evidence absent.
          const protectedRoot = current?.protectedRoot;
          const protectedStart = current?.protectedStart;
          const planningRecord =
            current !== null &&
            protectedStart !== undefined &&
            current.runId === this.protectedStartRunId &&
            (protectedRoot === undefined || this.protectedRootBound) &&
            current.state.phase === "planned" &&
            request.kind === "resume"
              ? (({ protectedRoot: _protectedRoot, protectedStart: _protectedStart, ...record }) => record)(
                  current,
                )
              : current;
          const decision = planNext(
            planningRecord,
            request.kind === "abort"
              ? request
              : {
                  kind: "resume",
                  inputs: request.inputs,
                  ...(request.keepFailed === undefined ? {} : { keepFailed: request.keepFailed }),
                  ...(checkpoint === undefined ? {} : { checkpoint }),
                },
          );
          if (decision instanceof TemplateRunStateError) return yield* Effect.fail(decision);
          const { action, change } = decision;
          if (!needsReceipt(action)) {
            if (action.kind === "checkpoint") {
              this.observation = {
                action: action.kind,
                version: Object.freeze(action.observed),
                step: action.step.id,
              };
            } else if (action.kind === "recovery-blocked") {
              this.observation = {
                action: action.recovery.kind,
                version: Object.freeze(action.observed),
              };
            } else this.observation = undefined;
            return [action, session] as const;
          }
          const record = change?.next ?? current;
          if (record === null)
            return yield* Effect.fail(
              runError(this.destination, "The journal cannot claim an action for a missing run."),
            );

          if (change !== undefined)
            yield* this.write(current, {
              ...change,
              next:
                change.next === null
                  ? null
                  : {
                      ...change.next,
                      ...(protectedStart === undefined ? {} : { protectedStart }),
                      ...(protectedRoot === undefined ? {} : { protectedRoot }),
                    },
            });
          this.observation = undefined;
          const token: ReceiptToken = Object.freeze({
            runId: record.runId,
            revision: record.revision,
            action: action.kind,
          });
          const claimed: NextAction = { ...action, token };
          return [claimed, { kind: "claimed", token } as const] as const;
        }),
    );
  }

  captureCheckpoint(observed: RunVersion, managedPaths: readonly string[]) {
    return SynchronizedRef.modifyEffect(this.session, (session) =>
      Effect.gen({ self: this }, function* () {
        const observation = this.observation;
        if (
          session.kind !== "open" ||
          observation?.action !== "checkpoint" ||
          observation.version !== observed
        )
          return yield* Effect.fail(runError(this.destination, "A current checkpoint request is required."));
        const current = yield* this.read;
        if (current === null || !sameVersion(current, observed))
          return yield* Effect.fail(runError(this.destination, "This checkpoint request is stale."));
        const preview = { action: "checkpoint", version: observed, step: observation.step } as const;
        this.observation = preview;
        const captured = yield* captureLockedTemplateCheckpoint(
          this.destination,
          this.bucket.path,
          managedPaths,
        );
        const ticket: symbol = Symbol("template checkpoint");
        this.observation = {
          ...preview,
          capture: { ticket, value: captured.checkpoint },
        };
        return [{ ticket, excluded: captured.excluded }, session] as const;
      }),
    );
  }

  captureApprovedCheckpoint(files: readonly string[]) {
    return this.recordApprovedCheckpoint(files, []).pipe(Effect.asVoid);
  }

  private recordApprovedCheckpoint(
    approvedFiles: readonly string[],
    approvedEmptyDirectories: readonly string[],
    inputs?: RunInputs,
  ) {
    const files = [...approvedFiles].sort();
    const directories = [...approvedEmptyDirectories].sort();
    return SynchronizedRef.modifyEffect(this.session, (session) =>
      Effect.gen({ self: this }, function* () {
        if (
          session.kind !== "open" ||
          files.length + directories.length === 0 ||
          new Set([...files, ...directories]).size !== files.length + directories.length ||
          files.some((path) => !isExportDocument(path)) ||
          directories.some((path) => !isExportEmptyDirectory(path))
        )
          return yield* new TemplateRunStateError({
            destination: this.destination,
            message:
              "A fresh capture requires explicit approval of eligible root documentation or empty directories.",
            remediation: "Review each entry and supply each approval only once.",
          });
        if ((yield* this.read) !== null)
          return yield* new TemplateRunStateError({
            destination: this.destination,
            message: "This destination already has a retained template journal.",
            remediation: "Use --inspect-checkpoint and preserve the current journal and snapshot.",
          });
        const { checkpoint } = yield* captureLockedTemplateCheckpoint(
          this.destination,
          this.bucket.path,
          [],
          files,
          directories,
        );
        yield* listLockedTemplateCheckpoint(this.destination, this.bucket.path, checkpoint);
        const next = newRun(this.destination, crypto.randomUUID(), {
          inputs: inputs ?? {
            mode: "add",
            templateDigest: sha256Hex("standalone-export-checkpoint"),
            planDigest: sha256Hex(JSON.stringify([this.destination, files])),
            answerDigest: sha256Hex("[]"),
          },
          steps: inputs === undefined ? [] : [{ id: "files" }],
        });
        const record: TemplateRunJournal = {
          ...next,
          state: { phase: inputs === undefined ? "captured" : "export-running" },
          initial: {
            ...checkpoint,
            exportScope: {
              allowed: files.length + directories.length,
              excluded: checkpoint.exportScope.excluded,
              protected: 0,
              approvedFiles: files,
              ...(directories.length === 0 ? {} : { approvedEmptyDirectories: directories }),
            },
          },
        };
        yield* this.write(null, {
          operation: inputs === undefined ? "capture-export" : "begin-export-run",
          next: record,
        });
        return [record, session] as const;
      }),
    );
  }

  readonly runWithExportCheckpoint = Effect.fn("TemplateRun.runWithExportCheckpoint")(function* <A, E, R>(
    this: LockedTemplateRun,
    files: readonly string[],
    directories: readonly string[],
    inputs: RunInputs,
    publish: Effect.Effect<A, E, R>,
  ) {
    const record = yield* this.recordApprovedCheckpoint(files, directories, inputs);
    const result = yield* publish;
    yield* this.write(record, {
      operation: "finish-export-run",
      next: { ...record, revision: record.revision + 1, state: { phase: "export-completed" } },
    });
    return result;
  });

  /** A verified checkpoint manifest is not worktree evidence or restore authority. */
  inspectRecoveryCheckpoint(observed: RunVersion) {
    return SynchronizedRef.modifyEffect(this.session, (session) =>
      Effect.gen({ self: this }, function* () {
        const inspectionError = (message: string) =>
          new TemplateRunStateError({
            destination: this.destination,
            message,
            remediation:
              "Preserve the destination, journal and snapshot. Request a current recovery inspection.",
          });
        const scope = this.observation?.action;
        if (
          session.kind !== "open" ||
          (scope !== "restore-step" && scope !== "restore-run") ||
          this.observation?.version !== observed
        )
          return yield* Effect.fail(inspectionError("A current recovery request is required."));
        const current = yield* this.read.pipe(
          mapFailures((error) =>
            error instanceof TemplateRunStateError
              ? inspectionError("This recovery request is stale.")
              : error,
          ),
        );
        if (current === null || !sameVersion(current, observed))
          return yield* Effect.fail(inspectionError("This recovery request is stale."));
        // Reselect from durable state, not the caller-visible preview.
        const decision = planNext(
          current,
          scope === "restore-step" ? { kind: "resume", inputs: current.inputs } : { kind: "abort" },
        );
        const target =
          !(decision instanceof TemplateRunStateError) && decision.action.kind === "recovery-blocked"
            ? decision.action.recovery
            : undefined;
        if (target?.kind !== scope || target.checkpoint === undefined)
          return yield* Effect.fail(
            inspectionError("The run has no retained checkpoint for this recovery request."),
          );
        const inspection = yield* readLockedTemplateCheckpoint(
          this.destination,
          this.bucket.path,
          target.checkpoint,
        );
        return [
          { kind: "verified-checkpoint-manifest", ref: target.checkpoint.ref, ...inspection },
          session,
        ] as const;
      }),
    );
  }

  readonly inspectInitialCheckpoint = Effect.fnUntraced(function* (this: LockedTemplateRun) {
    const current = yield* this.read;
    if ((yield* SynchronizedRef.get(this.session)).kind !== "open" || current?.initial === undefined)
      return yield* new TemplateRunStateError({
        destination: this.destination,
        message: "This destination has no retained initial template checkpoint to inspect.",
        remediation: "Check the destination and keep any existing journal and snapshot in place.",
      });
    const entries = yield* listLockedTemplateCheckpoint(this.destination, this.bucket.path, current.initial);
    const scope = current.initial.exportScope;
    return {
      inspection: "verified" as const,
      destination: this.destination,
      phase: current.state.phase,
      entries,
      emptyDirectories: current.initial.emptyDirectories,
      exportScope:
        scope === undefined
          ? { status: "unrecorded" as const }
          : {
              status:
                scope.approvedFiles === undefined ? ("inspection-only" as const) : ("authorized" as const),
              allowed: scope.allowed,
              excluded: scope.excluded,
              protected: scope.protected,
            },
    };
  });

  readonly exportInitialCheckpoint = Effect.fn("TemplateRun.exportInitialCheckpoint")(function* (
    this: LockedTemplateRun,
    folder: string,
  ) {
    const error = (message: string, remediation: string) =>
      new TemplateRunStateError({ destination: this.destination, message, remediation });
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/u.test(folder) || folder.trim() !== folder)
      return yield* error(
        "Choose a managed export folder name.",
        "Use a name of up to 63 lowercase letters, digits, or hyphens, beginning with a letter or digit.",
      );
    const current = yield* this.read;
    const checkpoint = current?.initial;
    if (
      (yield* SynchronizedRef.get(this.session)).kind !== "open" ||
      (current?.state.phase !== "captured" &&
        current?.state.phase !== "export-running" &&
        current?.state.phase !== "export-completed") ||
      checkpoint?.exportScope?.approvedFiles === undefined
    )
      return yield* error(
        "This destination has no export-authorized checkpoint.",
        "Use --inspect-checkpoint to inspect the retained record.",
      );
    const writer = (yield* ManagedCheckpointWriter) ?? (yield* linuxManagedExportWriter());
    if (writer === undefined)
      return yield* error(
        "A managed checkpoint export writer is unavailable.",
        "Use --inspect-checkpoint to verify the saved checkpoint.",
      );
    return yield* Effect.acquireUseRelease(
      writer.admit({
        folder,
        runId: current.runId,
        revision: current.revision,
        tree: checkpoint.ref,
        source: this.destination,
        journal: this.bucket.path,
      }),
      (claim) =>
        Effect.gen({ self: this }, function* () {
          const runRoot = dirname(this.bucket.path);
          if (
            basename(claim.location) !== folder ||
            isPathWithin(this.destination, claim.location) ||
            isPathWithin(claim.location, this.destination) ||
            isPathWithin(runRoot, claim.location) ||
            isPathWithin(claim.location, runRoot)
          )
            return yield* error(
              "The managed writer did not admit a distinct export location.",
              "Preserve the destination and checkpoint. Check managed export availability.",
            );
          const receipt =
            claim.outcome ??
            (yield* readLockedExportCheckpoint(this.destination, this.bucket.path, checkpoint).pipe(
              Effect.flatMap(claim.publish),
            ));
          if (receipt.kind === "occupied")
            return yield* error(
              "The managed export folder is already occupied.",
              "Choose a new managed folder name. Keep the existing folder in place.",
            );
          if (receipt.kind === "refused")
            return yield* error(
              "The managed writer refused to publish the checkpoint.",
              "Preserve the checkpoint and ask the managed writer operator to check export policy.",
            );
          if (
            receipt.kind !== "published" ||
            receipt.location !== claim.location ||
            receipt.runId !== current.runId ||
            receipt.revision !== current.revision ||
            receipt.tree !== checkpoint.ref
          )
            return yield* error(
              "The managed export outcome could not be confirmed.",
              "Preserve the managed folder and retained checkpoint. Check the same folder name for a confirmed receipt.",
            );
          return { export: "published" as const, folder: receipt.location };
        }),
      (claim) => claim.release ?? Effect.void,
    );
  });

  provisionProtectedRoot(
    expectedParent: { readonly device: bigint; readonly inode: bigint },
    checkpoint?: (point: "before-root" | "after-root") => void,
  ) {
    return Effect.uninterruptible(
      SynchronizedRef.modifyEffect(this.session, (session) =>
        Effect.gen({ self: this }, function* () {
          const current = yield* this.read;
          if (
            session.kind !== "open" ||
            current === null ||
            current.protectedStart === undefined ||
            current.runId !== this.protectedStartRunId ||
            current.revision !== 0 ||
            current.state.phase !== "planned" ||
            current.inputs.mode !== "new" ||
            current.steps.length !== 1 ||
            current.steps[0]?.id !== "files"
          )
            return yield* runError(this.destination, "Protected root creation requires a fresh journal.");
          const parentPath = dirname(this.destination);
          const result = yield* Effect.tryPromise({
            try: async () => {
              const parent = await open(parentPath, constants.O_DIRECTORY | constants.O_NOFOLLOW);
              let retained: Awaited<ReturnType<typeof publishProtectedRoot>> | undefined;
              try {
                const actual = await parent.stat({ bigint: true });
                const verifyParent = async () => {
                  const observed = await lstat(parentPath, { bigint: true });
                  if (
                    !observed.isDirectory() ||
                    observed.dev !== actual.dev ||
                    observed.ino !== actual.ino ||
                    actual.dev !== expectedParent.device ||
                    actual.ino !== expectedParent.inode
                  )
                    throw new AnonymousCreateError("admission");
                };
                await verifyParent();
                const identity = await publishProtectedRoot(
                  parent.fd,
                  basename(this.destination),
                  async (stage, root) => {
                    await Effect.runPromise(
                      this.write(current, {
                        operation: "record-protected-root",
                        next: {
                          ...current,
                          revision: 1,
                          protectedRoot: {
                            version: 1,
                            stage,
                            parentDevice: String(actual.dev),
                            parentInode: String(actual.ino),
                            device: String(root.device),
                            inode: String(root.inode),
                          },
                        },
                      }),
                    );
                    await verifyParent();
                    checkpoint?.("before-root");
                  },
                );
                retained = identity;
                checkpoint?.("after-root");
                await verifyParent();
                const root = await lstat(this.destination, { bigint: true });
                if (!root.isDirectory() || root.dev !== identity.device || root.ino !== identity.inode)
                  throw new AnonymousCreateError("visible-unsettled");
              } catch (error) {
                await parent.close().catch(() => {});
                await retained?.directory.close().catch(() => {});
                throw error;
              }
              try {
                await parent.close();
              } catch (error) {
                await retained.directory.close().catch(() => {});
                throw error;
              }
              return retained;
            },
            catch: () =>
              new TemplateRunStateError({
                destination: this.destination,
                message: "Protected root creation did not settle.",
                remediation: "Preserve the destination and journal for inspection.",
              }),
          });
          yield* Effect.addFinalizer(() =>
            Effect.promise(() => result.directory.close()).pipe(Effect.ignore),
          );
          this.protectedRootBound = true;
          return [{ device: result.device, inode: result.inode }, session] as const;
        }),
      ),
    );
  }

  recordProtectedCreateIntent(token: ReceiptToken, intent: ProtectedCreateIntent) {
    return SynchronizedRef.modifyEffect(this.session, (session) =>
      Effect.gen({ self: this }, function* () {
        if (session.kind !== "claimed" || session.token !== token || token.action !== "execute-step")
          return yield* runError(this.destination, "Protected creation requires the live files claim.");
        const current = yield* this.read;
        if (current === null || !sameVersion(current, token) || current.state.phase !== "running")
          return yield* runError(this.destination, "The protected creation claim is stale.");
        const next = {
          ...current,
          revision: current.revision + 1,
          state: { ...current.state, protectedCreate: intent },
        };
        const root = current.protectedRoot;
        if (
          current.protectedStart === undefined ||
          current.runId !== this.protectedStartRunId ||
          current.state.protectedCreate !== undefined ||
          (root !== undefined &&
            (!this.protectedRootBound ||
              root.device !== intent.rootDevice ||
              root.inode !== intent.rootInode)) ||
          !Schema.is(TemplateRunJournal)(next)
        )
          return yield* runError(this.destination, "This claim cannot record protected creation.");
        yield* this.write(current, { operation: "record-protected-create-intent", next });
        const updated = Object.freeze({ ...token, revision: next.revision });
        return [updated, { kind: "claimed", token: updated } as const] as const;
      }),
    );
  }

  readonly inspectProtectedCreate = Effect.fnUntraced(function* (this: LockedTemplateRun) {
    const record = yield* this.read;
    const intent = record?.state.phase === "running" ? record.state.protectedCreate : undefined;
    if (intent === undefined) return "unavailable" as const;
    const output = yield* Effect.promise(() => observeProtectedLeaf(this.destination, intent));
    if (output === "missing") return "not-visible" as const;
    return output === "unknown" ? ("unavailable" as const) : ("ambiguous-visible" as const);
  });

  publishProtectedCreate<R>(
    token: ReceiptToken,
    leaf: string,
    bytes: Uint8Array,
    expectedRoot: { readonly device: bigint; readonly inode: bigint },
    verifyPolicy: Effect.Effect<void, unknown, R>,
    checkpoint?: (point: "before-link" | "after-link") => void,
  ) {
    return Effect.uninterruptible(
      Effect.gen({ self: this }, function* () {
        const context = yield* Effect.context<R>();
        const session = yield* SynchronizedRef.get(this.session);
        if (session.kind !== "claimed" || session.token !== token || token.action !== "execute-step")
          return yield* runError(this.destination, "Protected creation requires the live files claim.");
        let updated: ReceiptToken | undefined;
        yield* Effect.tryPromise({
          try: async () => {
            const directory = await open(this.destination, constants.O_DIRECTORY | constants.O_NOFOLLOW);
            try {
              const identity = await directory.stat({ bigint: true });
              if (identity.dev !== expectedRoot.device || identity.ino !== expectedRoot.inode)
                throw new AnonymousCreateError("admission");
              const verifyRoot = async () => {
                const current = await lstat(this.destination, { bigint: true });
                if (
                  !current.isDirectory() ||
                  current.dev !== identity.dev ||
                  current.ino !== identity.ino ||
                  (await readdir(this.destination)).length !== 0
                )
                  throw new AnonymousCreateError("admission");
              };
              await verifyRoot();
              await Effect.runPromise(verifyPolicy.pipe(Effect.provide(context)));
              await publishAnonymousFile(
                directory.fd,
                leaf,
                bytes,
                async ({ device, inode }) => {
                  updated = await Effect.runPromise(
                    this.recordProtectedCreateIntent(token, {
                      version: 1,
                      leaf,
                      rootDevice: String(identity.dev),
                      rootInode: String(identity.ino),
                      device: String(device),
                      inode: String(inode),
                    }),
                  );
                  await Effect.runPromise(verifyPolicy.pipe(Effect.provide(context)));
                  await verifyRoot();
                  checkpoint?.("before-link");
                },
                async ({ device, inode }) => {
                  checkpoint?.("after-link");
                  const linked = await lstat(`/proc/self/fd/${directory.fd}/${leaf}`, { bigint: true });
                  const root = await lstat(this.destination, { bigint: true });
                  if (
                    !root.isDirectory() ||
                    root.dev !== identity.dev ||
                    root.ino !== identity.ino ||
                    !linked.isFile() ||
                    linked.dev !== device ||
                    linked.ino !== inode ||
                    linked.nlink !== 1n ||
                    linked.uid !== BigInt(process.getuid?.() ?? -1) ||
                    (linked.mode & 0o7777n) !== 0o600n ||
                    updated === undefined
                  )
                    throw new AnonymousCreateError("visible-unsettled");
                  await Effect.runPromise(this.finishProtectedCreate(updated, leaf, device, inode));
                },
              );
            } finally {
              await directory.close();
            }
          },
          catch: () =>
            new TemplateRunStateError({
              destination: this.destination,
              message: "Protected publication did not settle.",
              remediation: "Preserve the destination and journal for inspection.",
            }),
        });
        return yield* this.read;
      }),
    );
  }

  private finishProtectedCreate(token: ReceiptToken, leaf: string, device: bigint, inode: bigint) {
    return SynchronizedRef.modifyEffect(this.session, (live) =>
      Effect.gen({ self: this }, function* () {
        const current = yield* this.read;
        const intent = current?.state.phase === "running" ? current.state.protectedCreate : undefined;
        if (
          live.kind !== "claimed" ||
          live.token !== token ||
          current === null ||
          !sameVersion(current, token) ||
          intent?.leaf !== leaf ||
          intent.device !== String(device) ||
          intent.inode !== String(inode) ||
          (current.protectedRoot !== undefined &&
            (!this.protectedRootBound ||
              current.protectedRoot.device !== intent.rootDevice ||
              current.protectedRoot.inode !== intent.rootInode))
        )
          return yield* runError(
            this.destination,
            "The protected publication claim changed before settlement.",
          );
        const next = {
          ...current,
          revision: current.revision + 1,
          state: { phase: "completed" as const },
          protectedCompletion: intent,
        };
        yield* this.write(current, { operation: "finish-protected-create", next });
        return [next, { kind: "open" } as const] as const;
      }),
    );
  }

  settle(token: ReceiptToken, receipt: EffectReceipt) {
    return SynchronizedRef.modifyEffect(this.session, (session) =>
      Effect.gen({ self: this }, function* () {
        if (session.kind !== "claimed" || session.token !== token)
          return yield* Effect.fail(
            runError(this.destination, "This receipt token is stale or belongs to another session."),
          );
        const current = yield* this.read;
        if (current === null || !sameVersion(current, token))
          return yield* Effect.fail(
            runError(this.destination, "This receipt token refers to an older journal revision."),
          );
        const change = planReceipt(current, receipt);
        if (change instanceof TemplateRunStateError) return yield* Effect.fail(change);
        yield* this.write(current, change);
        return [change.next, { kind: "open" } as const] as const;
      }),
    );
  }
}

export const withTemplateRunJournal = Effect.fnUntraced(function* <A, E, R>(
  destination: string,
  body: (journal: LockedTemplateRun) => Effect.Effect<A, E, R>,
) {
  const held = yield* HeldAppLockKeys;
  if (held.size > 0) {
    const canonical = AbsolutePath.make(yield* canonicalMissingAppRoot(destination));
    return yield* Effect.fail(
      new TemplateRunStateError({
        destination: canonical,
        message: "A template journal cannot borrow an app mutation lock.",
        remediation:
          "Finish the enclosing app mutation and open the template journal from an independent operation.",
      }),
    );
  }
  const paths = yield* PathsService;
  const canonicalDestination = AbsolutePath.make(yield* canonicalMissingAppRoot(destination));
  const dataRoot = yield* canonicalMissingAppRoot(paths.roots.userDataRoot);
  if (isPathWithin(canonicalDestination, dataRoot) || isPathWithin(dataRoot, canonicalDestination))
    return yield* new TemplateRunStateError({
      destination: canonicalDestination,
      message: "The destination overlaps Lando’s private state.",
      remediation: "Use a project outside of Lando’s private state paths.",
    });
  return yield* withAppMutationLock(
    { id: "template-run", kind: "user", root: destination },
    Effect.gen(function* () {
      const canonical = AbsolutePath.make(yield* canonicalAppRoot(destination));
      const bucket = yield* openJournal(appIdentityKey("owner", canonical));
      return yield* LockedTemplateRun.use(canonical, bucket, body);
    }),
  );
});
