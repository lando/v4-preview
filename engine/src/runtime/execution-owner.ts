import { ExecutionPolicyError, ExecutionSessionClosedError } from "@lando/sdk/errors";
import {
  type ExecutionObservation,
  type ExecutionObservationSnapshot,
  ExecutionOperationMetadata,
  ExecutionPolicy,
  type ExecutionSessionOptions,
} from "@lando/sdk/execution";
import { RuntimeCwd } from "@lando/sdk/services";
import { Cause, Context, DateTime, Effect, Exit, Fiber, Schema, Scope, type Tracer } from "effect";
import { ExecutionAdmission, makeHostDecision, makeServiceDecision } from "../execution/admission.ts";
import { pinExecutionRoots } from "../execution/roots.ts";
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
  handle: (input: Input) => Effect.Effect<A, E, R>,
) {
  yield* requireIndependent();
  const { executionRoots, grants, references, unsupportedLimits, capacity, policyCapacity } = snapshot;
  if (unsupportedLimits) return yield* unsupported();
  // The policy carries exact reference strings, but no live session-store ownership proof.
  if ([...references].some((reference) => reference.startsWith("lando-session://")))
    return yield* new ExecutionPolicyError({
      message: "This execution owner cannot verify session-scoped secret references.",
      remediation: "Omit session-scoped references until their owning store can verify custody.",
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
  // The worker scope registers after the retained services, so reverse-order release drains it first.
  const workers = yield* Scope.fork(owner, "parallel");
  const isOpen = () => owner.state._tag !== "Closed" && workers.state._tag !== "Closed";
  const ensureOpen = Effect.suspend(() => (isOpen() ? Effect.void : Effect.fail(closed())));
  yield* ensureOpen;
  const invokeHandler = Effect.fnUntraced(function* (input: Input) {
    const scope = yield* Effect.scope;
    const live: Effect.Effect<void, ExecutionSessionClosedError> = Effect.flatMap(
      ExecutionAdmission,
      (current) =>
        isOpen() && scope.state._tag !== "Closed" && current === decision
          ? Effect.void
          : Effect.fail(closed()),
    );
    const authorizeSecret = Effect.fnUntraced(function* (reference: string) {
      yield* live;
      if (!references.has(reference))
        return yield* new ExecutionPolicyError({
          message: "The secret reference is not authorized for this invocation.",
          remediation: "Grant the exact reference before opening the execution owner.",
        });
    });
    const decision: NonNullable<Context.Service.Shape<typeof ExecutionAdmission>> = Object.freeze({
      ...makeHostDecision(grants.operations, live, sourceDirectory),
      authorizeSecret,
      // No environment verifier until retained ownership is established.
      authorizeService: makeServiceDecision(grants, live),
    });
    return yield* live.pipe(
      Effect.andThen(() => handle(input)),
      Effect.provideService(RuntimeCwd, workspace),
      Effect.provideService(ExecutionAdmission, decision),
    );
  });
  const id = crypto.randomUUID();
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
                const invocation = Effect.scoped(provideRuntime(invokeHandler(input), runtime));
                return yield* admitted(invocation).pipe(
                  Effect.onExit((exit) =>
                    DateTime.now.pipe(
                      Effect.flatMap((finishedAt) =>
                        append({
                          ...correlation,
                          finishedAt,
                          outcome: Exit.isSuccess(exit)
                            ? "succeeded"
                            : Cause.hasInterruptsOnly(exit.cause)
                              ? "cancelled"
                              : "failed",
                        }),
                      ),
                    ),
                  ),
                );
              }),
            );
          });
          const fiber = yield* Effect.forkIn(restore(work), workers);
          return yield* restore(Fiber.join(fiber)).pipe(Effect.onInterrupt(() => Fiber.interrupt(fiber)));
        }),
      ),
  };
});

/** Private handler only. No environment is bound to this owner. */
export const retainExecutionOwner = <Input, A, E, R>(
  options: typeof ExecutionSessionOptions.Type,
  handle: (input: Input) => Effect.Effect<A, E, R>,
) => makeExecutionOwner(snapshotPolicy(options), handle);
