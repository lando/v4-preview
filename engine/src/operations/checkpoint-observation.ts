import { matchesServiceContainer, observeWithinLimit } from "@lando/container-runtime/quiet-volume";
import { mapFailures } from "@lando/sdk/command-result";
import { AppCheckpointConflictError } from "@lando/sdk/errors";
import { type ServiceName, isIdleRunStatus } from "@lando/sdk/schema";
import type { ServiceRuntimeIdentity, ServiceRuntimeInfo } from "@lando/sdk/services";
import { Effect } from "effect";
import type { CheckpointTarget, LockedCheckpoint } from "./checkpoint-context.ts";

export type CheckpointRuntime = {
  readonly service: ServiceName;
  readonly identity: ServiceRuntimeIdentity;
};

export const runtimeConflict = (message: string, cause?: unknown) =>
  new AppCheckpointConflictError({
    reason: "holder-not-quiet",
    message,
    remediation: "Inspect the app's service containers and stop any other writers before retrying.",
    ...(cause === undefined ? {} : { cause }),
  });

export const checkpointSelector = ({ plan }: CheckpointTarget, service: ServiceName) => ({
  app: plan.id,
  service,
  plan,
});

export const observeCheckpointService = Effect.fnUntraced(function* (
  target: CheckpointTarget,
  service: ServiceName,
  admitted?: ServiceRuntimeInfo,
) {
  const { plan, provider } = target;
  const observed = yield* observeWithinLimit(provider.inspect(checkpointSelector(target, service)), {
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

export const exactRuntime = Effect.fnUntraced(function* (
  target: CheckpointTarget,
  expected: CheckpointRuntime,
) {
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
