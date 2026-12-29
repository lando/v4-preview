import { completionIntentServices } from "@lando/container-runtime/dependency-gates";
import { matchesServiceContainer, observeWithinLimit } from "@lando/container-runtime/quiet-volume";
import { mapFailures } from "@lando/sdk/command-result";
import { AppCheckpointConflictError } from "@lando/sdk/errors";
import { type ServiceName, isIdleRunStatus } from "@lando/sdk/schema";
import { ServiceReadiness, type ServiceRuntimeIdentity, type ServiceRuntimeInfo } from "@lando/sdk/services";
import { Effect, Exit } from "effect";
import { mergeFailure } from "../lifecycle/failure-compensation.ts";
import type { CheckpointTarget, LockedCheckpoint } from "./checkpoint-context.ts";
import { checkpointStopOrder, resumeCheckpointHolders } from "./checkpoint-order.ts";

const runtimeConflict = (message: string, cause?: unknown) =>
  new AppCheckpointConflictError({
    reason: "holder-not-quiet",
    message,
    remediation: "Inspect the app's service containers and stop any other writers before retrying.",
    ...(cause === undefined ? {} : { cause }),
  });

const selector = ({ plan }: CheckpointTarget, service: ServiceName) => ({ app: plan.id, service, plan });

const observeCheckpointService = Effect.fnUntraced(function* (
  target: CheckpointTarget,
  service: ServiceName,
  admitted?: ServiceRuntimeInfo,
) {
  const { plan, provider } = target;
  const observed = yield* observeWithinLimit(provider.inspect(selector(target, service)), {
    providerId: provider.id,
    what: `${service}'s checkpoint runtime`,
  }).pipe(
    Effect.catchTag("ServiceNotFoundError", () => Effect.succeed(undefined)),
    mapFailures((cause) => runtimeConflict(`The runtime for ${service} could not be inspected.`, cause)),
  );
  if (
    admitted !== undefined &&
    (admitted.status !== (observed?.status ?? "absent") ||
      admitted.containerId !== observed?.containerId ||
      admitted.imageIdentity !== observed?.imageIdentity)
  )
    return yield* runtimeConflict(`The runtime for ${service} changed after restore validation.`);
  if (observed === undefined || observed.status === "absent") return undefined;
  if (
    observed.containerId === undefined ||
    observed.imageIdentity === undefined ||
    !matchesServiceContainer(plan, provider.id, service, observed) ||
    (observed.status !== "running" && !isIdleRunStatus(observed.status))
  )
    return yield* runtimeConflict(`Service ${service} has no proven running or idle container.`);
  return {
    service,
    identity: { containerId: observed.containerId, imageIdentity: observed.imageIdentity },
    running: observed.status === "running",
    completed: observed.status === "exited" && observed.exitCode === 0,
  };
});

type Runtime = {
  readonly service: ServiceName;
  readonly identity: ServiceRuntimeIdentity;
};

const exactRuntime = Effect.fnUntraced(function* (target: CheckpointTarget, expected: Runtime) {
  const observed = yield* observeCheckpointService(target, expected.service);
  if (
    observed === undefined ||
    observed.identity.containerId !== expected.identity.containerId ||
    observed.identity.imageIdentity !== expected.identity.imageIdentity
  )
    return yield* runtimeConflict(`The inspected container for ${expected.service} changed.`);
  return observed;
});

export const assertQuietCheckpointVolumes = Effect.fnUntraced(function* (
  locked: LockedCheckpoint,
  names: ReadonlySet<string>,
) {
  yield* locked.verify;
  for (const { ref } of locked.volumes) {
    if (!names.has(ref.store)) continue;
    const holders = yield* observeWithinLimit(locked.provider.volumeHolders(ref), {
      providerId: locked.provider.id,
      what: `the holders of ${ref.store}`,
    });
    const active = holders.filter(({ idle }) => idle !== true);
    if (active.length > 0)
      return yield* runtimeConflict(
        `Volume ${ref.store} is still held by ${active.map(({ name }) => name).join(", ")}.`,
      );
  }
});

type Suspension = {
  readonly suspend: (
    services: readonly ServiceName[],
    admitted?: ReadonlyMap<ServiceName, ServiceRuntimeInfo>,
  ) => Effect.Effect<void, AppCheckpointConflictError>;
  readonly verifyQuiet: Effect.Effect<void, AppCheckpointConflictError>;
  readonly affected: () => readonly ServiceName[];
  readonly keepStopped: Effect.Effect<void>;
  readonly allowResume: Effect.Effect<void>;
};

/** Reconcile only the containers observed and submitted for suspension. */
export const withCheckpointSuspension = Effect.fnUntraced(function* <
  A,
  E,
  R,
  Cleanup = never,
  CleanupServices = never,
>(
  target: CheckpointTarget,
  body: (suspension: Suspension) => Effect.Effect<A, E, R>,
  reconcileStopped?: (services: readonly ServiceName[]) => Effect.Effect<void, Cleanup, CleanupServices>,
) {
  const { provider } = target;
  const attempted = new Map<ServiceName, Runtime>();
  const expected = new Map<ServiceName, Runtime | undefined>();
  let resumeAllowed = true;
  const verifyQuiet = Effect.gen(function* () {
    for (const [service, runtime] of expected) {
      if (runtime === undefined) {
        if ((yield* observeCheckpointService(target, service)) !== undefined)
          return yield* runtimeConflict(`A container for ${service} appeared during the checkpoint.`);
      } else if ((yield* exactRuntime(target, runtime)).running)
        return yield* runtimeConflict(`Service ${service} started before the checkpoint finished.`);
    }
  });
  const suspend = Effect.fnUntraced(function* (
    services: readonly ServiceName[],
    admitted?: ReadonlyMap<ServiceName, ServiceRuntimeInfo>,
  ) {
    const order = yield* checkpointStopOrder(target.plan, services);
    for (const service of order) {
      const observed = yield* observeCheckpointService(target, service, admitted?.get(service));
      expected.set(service, observed);
      if (observed?.running !== true) continue;
      const stop = provider.suspend;
      if (stop === undefined || provider.resume === undefined)
        return yield* runtimeConflict(
          `The provider cannot suspend and resume the exact container for ${service}.`,
        );
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          attempted.set(service, observed);
          yield* stop
            .call(provider, selector(target, service), observed.identity)
            .pipe(mapFailures((cause) => runtimeConflict(`Could not suspend ${service}.`, cause)));
          if ((yield* exactRuntime(target, observed)).running)
            return yield* runtimeConflict(`Service ${service} still runs after suspension.`);
        }),
      );
    }
  });
  const resumeAll = Effect.fnUntraced(function* (interruptible: typeof Effect.interruptible) {
    if (attempted.size === 0) return;
    const readiness = yield* ServiceReadiness;
    const jobs = completionIntentServices(target.plan);
    const pending = new Set(attempted.keys());
    const wait = (services: readonly ServiceName[]) =>
      interruptible(readiness.wait({ plan: target.plan, provider, services }));
    yield* resumeCheckpointHolders(
      target.plan,
      [...pending],
      Effect.fnUntraced(function* (node) {
        const service = node.service.name;
        const entry = attempted.get(service);
        if (entry === undefined) return yield* runtimeConflict(`No suspended container for ${service}.`);
        switch (node._tag) {
          case "service": {
            if ((yield* exactRuntime(target, entry)).running) return;
            const resume = provider.resume?.(selector(target, service), entry.identity);
            if (resume === undefined) return yield* runtimeConflict(`Could not resume ${service}.`);
            yield* resume.pipe(
              mapFailures((cause) => runtimeConflict(`Could not resume ${service}.`, cause)),
            );
            const observed = yield* exactRuntime(target, entry);
            if (!observed.running && !(observed.completed && jobs.has(service)))
              return yield* runtimeConflict(`Service ${service} did not stay running after resume.`);
            return;
          }
          case "gate": {
            if (node.condition === "service_started") return;
            pending.delete(service);
            yield* wait([service]);
            // A successful one-shot exit is not evidence for a different consumer's healthy gate.
            const checked = yield* exactRuntime(target, entry);
            const met = {
              service_healthy: checked.running,
              service_completed_successfully: checked.completed,
            };
            if (!met[node.condition])
              return yield* runtimeConflict(
                `Service ${service} did not satisfy ${node.condition} after resume.`,
              );
            return;
          }
          default:
            return node satisfies never;
        }
      }),
    );
    if (pending.size > 0) yield* wait([...pending]);
  });
  return yield* Effect.uninterruptibleMask((interruptible) =>
    Effect.gen(function* () {
      const result = yield* Effect.exit(
        interruptible(
          body({
            suspend,
            verifyQuiet,
            affected: () => [...attempted.keys()],
            keepStopped: Effect.sync(() => {
              resumeAllowed = false;
            }),
            allowResume: Effect.sync(() => {
              resumeAllowed = true;
            }),
          }),
        ),
      );
      const resumed = yield* Effect.exit(resumeAllowed ? resumeAll(interruptible) : Effect.void);
      if (resumeAllowed && Exit.isSuccess(resumed)) return yield* result;
      const failure = Exit.isFailure(resumed)
        ? Exit.isFailure(result)
          ? mergeFailure(result.cause, resumed.cause, "cleanup")
          : resumed.cause
        : Exit.isFailure(result)
          ? result.cause
          : undefined;
      if (failure === undefined) return yield* result;
      if (reconcileStopped === undefined) return yield* Effect.failCause(failure);
      const reconcile = yield* Effect.exit(
        Effect.gen(function* () {
          const stopped = yield* Effect.filter([...attempted.values()], (entry) =>
            exactRuntime(target, entry).pipe(Effect.map(({ running }) => !running)),
          );
          if (stopped.length > 0) yield* reconcileStopped(stopped.map(({ service }) => service));
        }),
      );
      return yield* Effect.failCause(
        Exit.isFailure(reconcile) ? mergeFailure(failure, reconcile.cause, "cleanup") : failure,
      );
    }),
  );
});
