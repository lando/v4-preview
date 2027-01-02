import { annotateFailureRole, mapFailures, mergeFailure } from "@lando/sdk/command-result";
import { ExecutionPolicyError, ExecutionSessionClosedError } from "@lando/sdk/errors";
import type { ExecutionEvent } from "@lando/sdk/events";
import {
  type ExecutionObservation,
  type ExecutionObservationSnapshot,
  ExecutionOperationMetadata,
  ExecutionPolicy,
  type ExecutionSessionOptions,
} from "@lando/sdk/execution";
import { REDACTED } from "@lando/sdk/secrets";
import { EventService, RuntimeCwd } from "@lando/sdk/services";
import { Cause, Context, DateTime, Deferred, Effect, Exit, Fiber, Schema, Scope, type Tracer } from "effect";
import { ExecutionAdmission, makeHostDecision, makeServiceDecision } from "../execution/admission.ts";
import { type IssuedExec, issuedExecCall } from "../execution/issued-exec.ts";
import { pinExecutionRoots } from "../execution/roots.ts";
import {
  type SessionCredential,
  isSessionReference,
  issueSessionCredentials,
} from "../execution/session-credentials.ts";
import { commitExecutionEvent } from "../services/event-delivery.ts";
import { provideRuntime, runtimeServiceContext } from "./observability.ts";

const closed = () =>
  new ExecutionSessionClosedError({
    message: "The execution owner is closed.",
    remediation: "Open a new execution session before running another operation.",
  });

const readMetadata = Schema.decodeUnknownEffect(ExecutionOperationMetadata);

const metadataDenied = () =>
  new ExecutionPolicyError({
    message: "The execution operation metadata is invalid.",
    remediation: "Provide a short nonsecret name and optional source identity.",
  });

// Decoding fills in policy defaults, so only non-default policy ceilings are distinguishable.
const policyDefaults = Schema.decodeUnknownSync(ExecutionPolicy)({ operations: [], sourceRoots: [] });
const byteLimits = ["captureBytes", "artifactBytes", "sessionArtifactBytes"] as const;
const unsupported = () =>
  new ExecutionPolicyError({
    message: "This execution owner cannot enforce nested policies, deadlines or custom byte limits.",
    remediation: "Use an independent owner with default byte limits and no deadline.",
  });

const requireIndependent = Effect.fnUntraced(function* () {
  if ((yield* ExecutionAdmission) !== undefined) return yield* unsupported();
});

const snapshotPolicy = (options: typeof ExecutionSessionOptions.Type) => {
  const { policy } = options;
  return {
    executionRoots: pinExecutionRoots(options),
    hasLabel: options.label !== undefined,
    grants: {
      operations: [...policy.operations],
      mutableEnvironments: policy.mutableEnvironments.map((target) => ({ ...target })),
    },
    references: new Set(policy.secretReferences),
    unsupportedLimits:
      options.deadlineMs !== undefined ||
      policy.deadlineMs !== undefined ||
      byteLimits.some((key) => options[key] !== undefined || policy[key] !== policyDefaults[key]),
    capacity: options.observationRecords ?? policy.observationRecords,
    policyCapacity: policy.observationRecords,
  };
};

const makeExecutionOwner = Effect.fnUntraced(function* <Input, A, E, R>(
  snapshot: ReturnType<typeof snapshotPolicy>,
  seeds: readonly SessionCredential[],
  handle: (input: Input) => Effect.Effect<A, E, R>,
  issued: ReturnType<typeof issuedExecCall> | undefined,
) {
  yield* requireIndependent();
  const { executionRoots, grants, references, unsupportedLimits, capacity, policyCapacity } = snapshot;
  if (unsupportedLimits) return yield* unsupported();
  // The policy carries exact reference strings, but no live session-store ownership proof.
  if ([...references].some(isSessionReference))
    return yield* new ExecutionPolicyError({
      message: "A policy string cannot establish session credential ownership.",
      remediation: "Use only references issued by this owner.",
    });
  if (capacity > policyCapacity)
    return yield* new ExecutionPolicyError({
      message: "The requested observation count exceeds execution policy.",
      remediation: "Request at most the policy observation limit.",
    });
  const currentRuntime = yield* Effect.context<Exclude<R, Scope.Scope | RuntimeCwd | Tracer.ParentSpan>>();
  const runtime = runtimeServiceContext(Context.omit(Scope.Scope, RuntimeCwd)(currentRuntime));
  const owner = yield* Effect.scope;
  if (owner.state._tag === "Closed") return yield* closed();
  if (owner.strategy !== "sequential")
    return yield* new ExecutionPolicyError({
      message: "The execution owner requires a sequential release scope.",
      remediation: "Acquire the retained runtime and its owner inside the same sequential scope.",
    });
  const { workspace, revalidate, sourceDirectory } = yield* executionRoots;
  const id = crypto.randomUUID();
  const credentials = yield* issueSessionCredentials(id, seeds);
  const events = Context.getOrUndefined(runtime, EventService);
  // Losing an event is distinct from rejecting offers to individual full queues.
  let unavailableEvents = 0;
  let rejectedDeliveries = 0;
  let cleanupOutcome: "complete" | "incomplete" | undefined;
  const emit = (event: ExecutionEvent) =>
    Effect.sync(() => {
      if (event._tag === "execution-session-closed") cleanupOutcome = event.cleanup;
      // Never invoke an injected publisher, observer or redactor on the drain path.
      try {
        const rejected = commitExecutionEvent(events, event);
        if (rejected === undefined) unavailableEvents++;
        else rejectedDeliveries += rejected;
      } catch {
        // An observational failure cannot replace the operation or its cleanup.
        unavailableEvents++;
      }
    });
  const session = { sessionId: id, scope: "execution" } as const;
  let incomplete = false;
  // One finalizer brackets the worker drain and runs before the retained services release.
  const workers = yield* Scope.make("parallel");
  const isOpen = () => owner.state._tag !== "Closed" && workers.state._tag !== "Closed";
  const ensureOpen = Effect.suspend(() => (isOpen() ? Effect.void : Effect.fail(closed())));
  yield* Effect.uninterruptible(
    Effect.gen(function* () {
      const published = yield* Deferred.make<void>();
      let opening = false;
      yield* Scope.addFinalizerExit(owner, (exit) =>
        Effect.gen(function* () {
          credentials.clear();
          // An already closed scope runs a newly added finalizer inline.
          if (!opening) return;
          yield* Deferred.await(published);
          yield* emit({ ...session, _tag: "execution-session-closing", timestamp: yield* DateTime.now });
          const drain = yield* Effect.exit(Scope.close(workers, exit));
          yield* emit({
            ...session,
            _tag: "execution-session-closed",
            timestamp: yield* DateTime.now,
            cleanup: incomplete || Exit.isFailure(drain) ? "incomplete" : "complete",
          });
          return yield* drain;
        }),
      );
      if (!isOpen()) return yield* closed();
      opening = true;
      yield* DateTime.now.pipe(
        Effect.flatMap((timestamp) =>
          emit({
            ...session,
            _tag: "execution-session-opened",
            timestamp,
            ...(snapshot.hasLabel ? { label: REDACTED } : {}),
            policy: { operations: [...grants.operations] },
          }),
        ),
        Effect.ensuring(Deferred.succeed(published, undefined)),
      );
    }),
  );
  yield* ensureOpen;
  const invokeHandler = Effect.fnUntraced(function* (input: Input, used: Set<string>) {
    const scope = yield* Effect.scope;
    const live: Effect.Effect<void, ExecutionSessionClosedError> = Effect.flatMap(
      ExecutionAdmission,
      (current) =>
        isOpen() && scope.state._tag !== "Closed" && current === decision && (!issued || issued.open())
          ? Effect.void
          : Effect.fail(closed()),
    );
    const authorizeSecret = Effect.fnUntraced(function* (reference: string) {
      yield* live;
      if (isSessionReference(reference)) return yield* credentials.check([reference]);
      if (!references.has(reference))
        return yield* new ExecutionPolicyError({
          message: "The secret reference is not authorized for this invocation.",
          remediation: "Grant the exact reference before opening the execution owner.",
        });
    });
    // Values already delivered can travel through preparation before final dispatch.
    const recheck = Effect.gen(function* () {
      yield* live;
      if (used.size) yield* credentials.check(used);
    });
    const verify = issued?.claim();
    if (issued && !verify)
      return yield* new ExecutionPolicyError({
        message: "The issued execution call was already consumed.",
        remediation: "Use a new authorized invocation.",
      });
    const decision: NonNullable<Context.Service.Shape<typeof ExecutionAdmission>> = Object.freeze({
      ...makeHostDecision(grants.operations, recheck, sourceDirectory),
      authorizeSecret,
      authorizeService: makeServiceDecision(grants, recheck, verify),
    });
    credentials.bind(decision, used, live);
    return yield* live.pipe(
      Effect.andThen(() => handle(input)),
      Effect.provideService(RuntimeCwd, workspace),
      Effect.provideService(ExecutionAdmission, decision),
    );
  });
  const slots: ExecutionObservation[] = [];
  let oldest = 0;
  let droppedRecords = 0;
  const append = (record: ExecutionObservation) =>
    Effect.sync(() => {
      if (slots.length < capacity) {
        slots.push(record);
      } else {
        droppedRecords += 1;
        if (capacity === 0) return;
        slots[oldest] = record;
        oldest = (oldest + 1) % capacity;
      }
    });
  return {
    id,
    credentials: credentials.grants,
    // Only aggregate delivery and cleanup evidence survives closure.
    delivery: Effect.sync(() => ({ unavailableEvents, rejectedDeliveries, cleanup: cleanupOutcome })),
    observations: Effect.suspend(() => {
      if (!isOpen()) return Effect.fail(closed());
      // Keep the open check and detached copy in the same synchronous turn.
      const snapshot: ExecutionObservationSnapshot = {
        records: [...slots.slice(oldest), ...slots.slice(0, oldest)].map((record) => ({
          ...record,
          metadata: { ...record.metadata },
          startedAt: DateTime.makeUnsafe(DateTime.toEpochMillis(record.startedAt)),
          finishedAt: DateTime.makeUnsafe(DateTime.toEpochMillis(record.finishedAt)),
        })),
        droppedRecords,
      };
      return Effect.succeed(snapshot);
    }),
    invoke: (metadata: ExecutionOperationMetadata, input: Input) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          yield* ensureOpen;
          yield* requireIndependent();
          const { name, source } = yield* readMetadata(metadata).pipe(
            Effect.catch(() => Effect.fail(metadataDenied())),
          );
          const safeMetadata = { name, ...(source === undefined ? {} : { source }) };
          const used = new Set<string>();
          const work = Effect.gen(function* () {
            yield* ensureOpen;
            yield* revalidate;

            return yield* Effect.uninterruptibleMask((admitted) =>
              Effect.gen(function* () {
                yield* ensureOpen;
                const correlation = {
                  sessionId: id,
                  operationId: crypto.randomUUID(),
                  metadata: safeMetadata,
                  startedAt: yield* DateTime.now,
                };
                const operation = (timestamp: DateTime.Utc) => ({
                  ...session,
                  operationId: correlation.operationId,
                  metadata: { name: REDACTED, ...(source === undefined ? {} : { source: REDACTED }) },
                  timestamp: DateTime.makeUnsafe(DateTime.toEpochMillis(timestamp)),
                });
                yield* emit({
                  ...operation(correlation.startedAt),
                  _tag: "execution-operation-started",
                });
                const scope = yield* Scope.make();
                const result = yield* Effect.exit(
                  admitted(Scope.provide(provideRuntime(invokeHandler(input, used), runtime), scope)),
                );
                // Track release separately so a finalizer defect cannot replace the primary cause.
                const cleanup = yield* Effect.exit(Scope.close(scope, result));
                if (Exit.isFailure(cleanup)) incomplete = true;
                const finishedAt = yield* DateTime.now;
                const outcome =
                  Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause)
                    ? "cancelled"
                    : Exit.isFailure(result) || Exit.isFailure(cleanup)
                      ? "failed"
                      : "succeeded";
                yield* append({ ...correlation, finishedAt, outcome });
                yield* emit({ ...operation(finishedAt), _tag: "execution-operation-finished", outcome });
                if (Exit.isFailure(cleanup))
                  return yield* Effect.failCause(
                    Exit.isFailure(result)
                      ? mergeFailure(result.cause, cleanup.cause, "cleanup")
                      : annotateFailureRole(cleanup.cause, "cleanup"),
                  );
                return yield* result;
              }),
            );
          });
          const fiber = yield* Effect.forkIn(restore(work), workers);
          const value = yield* restore(Fiber.join(fiber)).pipe(
            Effect.onInterrupt(() => Fiber.interrupt(fiber)),
          );
          // Cleanup and finished delivery can suspend after the operation succeeded.
          // Withhold a stale result without rewriting its observation or retrying the work.
          if (used.size) {
            yield* ensureOpen;
            yield* credentials.check(used).pipe(
              mapFailures(
                () =>
                  new ExecutionPolicyError({
                    message: "The operation completed but its result is no longer authorized.",
                    remediation: "Check the completed operation before considering a retry.",
                  }),
              ),
            );
          }
          return value;
        }),
      ),
  };
});

/** Private handler only. Without an issued call, no service is authorized. */
export const retainExecutionOwner = <Input, A, E, R>(
  options: typeof ExecutionSessionOptions.Type,
  handle: (input: Input) => Effect.Effect<A, E, R>,
  seeds: readonly SessionCredential[] = [],
  issued?: IssuedExec,
) =>
  makeExecutionOwner(
    snapshotPolicy(options),
    seeds.map(({ value, expiresAt }) => ({ value, expiresAt })),
    handle,
    issued && issuedExecCall(issued),
  );
