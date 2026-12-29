import { completionIntentServices } from "@lando/container-runtime/dependency-gates";
import { observeWithinLimit } from "@lando/container-runtime/quiet-volume";
import { annotateFailureContext, mapFailures } from "@lando/sdk/command-result";
import type { AppCheckpointConflictError, EventError } from "@lando/sdk/errors";
import { PostServiceStopEvent, PreServiceStopEvent } from "@lando/sdk/events";
import { type ServiceName, isIdleRunStatus } from "@lando/sdk/schema";
import {
  EventService,
  ServiceReadiness,
  type ServiceRuntimeIdentity,
  type ServiceRuntimeInfo,
} from "@lando/sdk/services";
import { Cause, DateTime, Effect, Exit } from "effect";
import { userAppRef } from "../landofile/app-resolution.ts";
import { mergeFailure } from "../lifecycle/failure-compensation.ts";
import type { CheckpointTarget } from "./checkpoint-context.ts";
import {
  type CheckpointRuntime,
  checkpointSelector,
  exactRuntime,
  observeCheckpointService,
  runtimeConflict,
} from "./checkpoint-observation.ts";
import { checkpointStopOrder, resumeCheckpointHolders } from "./checkpoint-order.ts";
import { actionableContainers } from "./owned-containers.ts";
import { prepareSelectedStopReconciliation } from "./stop-selection.ts";

const reconcileStopped = Effect.fnUntraced(function* <E>(
  target: CheckpointTarget,
  attempted: Iterable<CheckpointRuntime>,
  failure: Cause.Cause<E>,
) {
  const { plan, provider } = target;
  let combined: Cause.Cause<E | AppCheckpointConflictError> = failure;
  const stopped = new Map<ServiceName, ServiceRuntimeIdentity>();
  for (const entry of attempted) {
    const inspected = yield* Effect.exit(exactRuntime(target, entry));
    if (Exit.isFailure(inspected)) combined = mergeFailure(combined, inspected.cause, "cleanup");
    else if (!inspected.value.running) stopped.set(entry.service, entry.identity);
  }
  const reconcile = Effect.gen(function* () {
    if (stopped.size === 0) return;
    const observed = yield* observeWithinLimit(provider.list({ app: plan.id, includeUnplanned: true }), {
      providerId: provider.id,
      what: "the app's containers after checkpoint suspension",
    });
    const owned = actionableContainers(plan, plan.services, observed);
    // Keep the exact inspections if listing fails, but never select a replacement from a newer inventory.
    for (const [service, identity] of stopped) {
      const [current, other] = owned.filter((container) => container.service === service);
      if (
        other !== undefined ||
        current?.containerId !== identity.containerId ||
        current.status === "absent" ||
        current.publications.status === "missing" ||
        !isIdleRunStatus(current.status) ||
        (current.imageIdentity !== undefined && current.imageIdentity !== identity.imageIdentity)
      ) {
        stopped.delete(service);
        const conflict = runtimeConflict(`The stopped container for ${service} changed during cleanup.`);
        combined = mergeFailure(combined, Cause.fail(conflict), "cleanup");
      }
    }
    if (stopped.size === 0) return;
    const prepared = yield* prepareSelectedStopReconciliation(
      { plan, provider, app: userAppRef(plan) },
      new Set(stopped.keys()),
      owned,
    );
    yield* prepared.reconcile;
  });
  const result = yield* Effect.exit(reconcile);
  return {
    cause: Exit.isFailure(result) ? mergeFailure(combined, result.cause, "cleanup") : combined,
    stoppedServices: [...stopped.keys()],
  };
});

type Suspension = {
  readonly suspend: (
    services: readonly ServiceName[],
    admitted?: ReadonlyMap<ServiceName, ServiceRuntimeInfo>,
  ) => Effect.Effect<void, AppCheckpointConflictError | EventError>;
  readonly verifyQuiet: Effect.Effect<void, AppCheckpointConflictError>;
  readonly keepStopped: Effect.Effect<void>;
  readonly allowResume: Effect.Effect<void>;
};

/** Reconcile only the containers observed and submitted for suspension. */
export const withCheckpointSuspension = Effect.fnUntraced(function* <A, E, R>(
  target: CheckpointTarget,
  body: (suspension: Suspension) => Effect.Effect<A, E, R>,
) {
  const { plan, provider } = target;
  const events = yield* EventService;
  const attempted = new Map<ServiceName, CheckpointRuntime>();
  const expected = new Map<ServiceName, CheckpointRuntime | undefined>();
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
    const order = yield* checkpointStopOrder(plan, services);
    for (const service of order) {
      const observed = yield* observeCheckpointService(target, service, admitted?.get(service));
      expected.set(service, observed);
      if (observed?.running !== true) continue;
      const stop = provider.suspend;
      if (stop === undefined || provider.resume === undefined)
        return yield* runtimeConflict(
          `The provider cannot suspend and resume the exact container for ${service}.`,
        );
      const lifecycle = { appRef: userAppRef(plan), serviceName: service, providerId: plan.provider };
      yield* events.publish(
        PreServiceStopEvent.make({
          ...lifecycle,
          eventName: "pre-service-stop",
          timestamp: yield* DateTime.now,
        }),
      );
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          attempted.set(service, observed);
          yield* stop
            .call(provider, checkpointSelector(target, service), observed.identity)
            .pipe(mapFailures((cause) => runtimeConflict(`Could not suspend ${service}.`, cause)));
          if ((yield* exactRuntime(target, observed)).running)
            return yield* runtimeConflict(`Service ${service} still runs after suspension.`);
        }),
      );
      yield* events.publish(
        PostServiceStopEvent.make({
          ...lifecycle,
          eventName: "post-service-stop",
          timestamp: yield* DateTime.now,
        }),
      );
    }
  });
  const resumeAll = Effect.fnUntraced(function* (interruptible: typeof Effect.interruptible) {
    if (attempted.size === 0) return;
    const readiness = yield* ServiceReadiness;
    const jobs = completionIntentServices(plan);
    const pending = new Set(attempted.keys());
    const wait = (services: readonly ServiceName[]) =>
      interruptible(readiness.wait({ plan, provider, services }));
    yield* resumeCheckpointHolders(
      plan,
      [...pending],
      Effect.fnUntraced(function* (node) {
        const service = node.service.name;
        const entry = attempted.get(service);
        if (entry === undefined) return yield* runtimeConflict(`No suspended container for ${service}.`);
        switch (node._tag) {
          case "service": {
            if ((yield* exactRuntime(target, entry)).running) return;
            const resume = provider.resume?.(checkpointSelector(target, service), entry.identity);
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
            keepStopped: Effect.sync(() => {
              resumeAllowed = false;
            }),
            allowResume: Effect.sync(() => {
              resumeAllowed = true;
            }),
          }),
        ),
      );
      if (!resumeAllowed) {
        if (Exit.isSuccess(result)) return result.value;
        const { cause, stoppedServices } = yield* reconcileStopped(target, attempted.values(), result.cause);
        return yield* Effect.failCause(annotateFailureContext(cause, { stoppedServices }));
      }
      const resumed = yield* Effect.exit(resumeAll(interruptible));
      if (Exit.isSuccess(resumed)) return yield* result;
      const failure = Exit.isFailure(result)
        ? mergeFailure(result.cause, resumed.cause, "cleanup")
        : resumed.cause;
      const { cause } = yield* reconcileStopped(target, attempted.values(), failure);
      return yield* Effect.failCause(cause);
    }),
  );
});
