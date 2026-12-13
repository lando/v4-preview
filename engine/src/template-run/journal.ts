import { mapFailures } from "@lando/sdk/command-result";
import { StateStoreError } from "@lando/sdk/errors";
import { AbsolutePath, appIdentityKey } from "@lando/sdk/schema";
import { PathsService, StateStore, type StateWrite } from "@lando/sdk/services";
import { resolveStatePath } from "@lando/state-store/paths";
import { Effect, SynchronizedRef } from "effect";
import {
  HeldAppLockKeys,
  canonicalAppRoot,
  canonicalMissingAppRoot,
  withAppMutationLock,
} from "../operations/app-mutation-lock.ts";
import { captureLockedTemplateCheckpoint } from "./checkpoint.ts";
import {
  type Change,
  type EffectAction,
  type EffectReceipt,
  type RunRequest,
  type RunStart,
  type RunVersion,
  TEMPLATE_RUN_JOURNAL_VERSION,
  TemplateRunJournal,
  TemplateRunStateError,
  newRun,
  planNext,
  planReceipt,
  runError,
  sameVersion,
  templateRunTransitions,
} from "./journal-state.ts";

const openJournal = Effect.fnUntraced(function* (key: string) {
  const paths = yield* PathsService;
  const store = yield* StateStore;
  const directory = yield* resolveStatePath("userData", "template-runs", key, "template-run", paths.roots);
  return yield* store.open({
    root: { path: AbsolutePath.make(directory.file) },
    key: "journal.json",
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

/** Check a planned destination without creating it or acquiring a mutation lock. */
export const assertNoTemplateRun = Effect.fn("TemplateRun.assertNoRun")(function* (destination: string) {
  const canonical = AbsolutePath.make(yield* canonicalMissingAppRoot(destination));
  const bucket = yield* openJournal(appIdentityKey("owner", canonical));
  if ((yield* bucket.get.pipe(mapFailures(journalFailure))) !== null)
    return yield* new TemplateRunStateError({
      destination: canonical,
      message: "An unfinished template run owns this destination.",
      remediation: "Preserve the project and its journal, or choose another empty destination.",
    });
});

interface ReceiptToken extends RunVersion {
  readonly action: EffectAction["kind"];
}

type Review = Exclude<ReturnType<typeof planNext>, TemplateRunStateError>["action"];
type NextAction = Exclude<Review, EffectAction> | (EffectAction & { readonly token: ReceiptToken });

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
  private observation:
    | { readonly action: "checkpoint" | "restore-step" | "restore-run"; readonly version: RunVersion }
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
    return SynchronizedRef.modifyEffect(this.session, (session) =>
      Effect.gen({ self: this }, function* () {
        if (session.kind !== "open")
          return yield* Effect.fail(
            runError(this.destination, "The journal cannot start a run in this session."),
          );
        const record = newRun(this.destination, crypto.randomUUID(), input);
        yield* this.write(null, { operation: "start", next: record });
        return [record, session] as const;
      }),
    );
  }

  /** A recovery refusal is a read. A claimed effect is returned only after its intent is durable. */
  next(request: RunRequest) {
    return SynchronizedRef.modifyEffect<Session, NextAction, StateStoreError | TemplateRunStateError, never>(
      this.session,
      (session) =>
        Effect.gen({ self: this }, function* () {
          if (session.kind !== "open")
            return yield* Effect.fail(
              runError(this.destination, "The journal cannot issue another action in this session."),
            );
          const checkpoint = request.kind === "resume" ? request.checkpoint : undefined;
          if (
            checkpoint !== undefined &&
            (this.observation?.action !== "checkpoint" || this.observation.version !== checkpoint.observed)
          )
            return yield* Effect.fail(
              runError(this.destination, "This checkpoint was captured outside the current journal session."),
            );
          const current = yield* this.read;
          const { evidence, ...unverified } = request;
          const reviewed =
            evidence !== undefined &&
            this.observation?.action === evidence.action &&
            this.observation.version === evidence.observed;
          const decision = planNext(current, reviewed ? request : unverified);
          if (decision instanceof TemplateRunStateError) return yield* Effect.fail(decision);
          const { action, change } = decision;
          if (!needsReceipt(action)) {
            if (action.kind === "checkpoint" || action.kind === "recovery-blocked") {
              this.observation = {
                action: action.kind === "checkpoint" ? "checkpoint" : action.recovery.kind,
                version: Object.freeze(action.observed),
              };
            }
            return [action, session] as const;
          }
          const record = change?.next ?? current;
          if (record === null)
            return yield* Effect.fail(
              runError(this.destination, "The journal cannot claim an action for a missing run."),
            );

          if (change !== undefined) yield* this.write(current, change);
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
        if (
          session.kind !== "open" ||
          this.observation?.action !== "checkpoint" ||
          this.observation.version !== observed
        )
          return yield* Effect.fail(runError(this.destination, "A current checkpoint request is required."));
        const current = yield* this.read;
        if (current === null || !sameVersion(current, observed))
          return yield* Effect.fail(runError(this.destination, "This checkpoint request is stale."));
        const captured = yield* captureLockedTemplateCheckpoint(this.destination, managedPaths);
        return [captured, session] as const;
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
  return yield* withAppMutationLock(
    { id: "template-run", kind: "user", root: destination },
    Effect.gen(function* () {
      const canonical = AbsolutePath.make(yield* canonicalAppRoot(destination));
      const bucket = yield* openJournal(appIdentityKey("owner", canonical));
      return yield* LockedTemplateRun.use(canonical, bucket, body);
    }),
  );
});

/** @public Names the journal error in inferred declarations emitted by Core's template commands. */
export { TemplateRunStateError } from "./journal-state.ts";
