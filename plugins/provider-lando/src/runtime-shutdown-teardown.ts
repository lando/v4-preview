import type { HostMaintenanceContribution, PluginStateStore } from "@lando/sdk/plugins";
import { hostPlatformFamily } from "@lando/sdk/schema";
import { HostEnvironment } from "@lando/sdk/services";
import { Effect } from "effect";
import { buildManagedRuntimeServiceSpec, terminateOwnedRuntimeService } from "./managed-runtime-service.ts";
import { makeRuntimeShutdownStore } from "./runtime-shutdown.ts";

// The receipt is evidence for a later status read, never a precondition for stopping:
// when the lock or receipt store fails before teardown ran, poweroff still stops the runtime.
export const withRuntimeShutdownReceipt = (
  stateStore: PluginStateStore,
  teardown: ReturnType<typeof terminateOwnedRuntimeService>,
) => {
  let completed: Effect.Success<typeof teardown> | undefined;
  return stateStore
    .withLock(
      "runtime-launch",
      Effect.gen(function* () {
        const receipt = yield* makeRuntimeShutdownStore(stateStore);
        const before = yield* receipt.read.pipe(Effect.catch(() => Effect.succeed(null)));
        const result = yield* teardown;
        completed = result;
        if (result.quiescent === true && before !== null) {
          yield* receipt.quiesce(before.generation).pipe(Effect.catch(() => Effect.void));
        }
        return result;
      }),
      { wait: "operation", resource: "the Lando container runtime" },
    )
    .pipe(Effect.catch(() => (completed === undefined ? teardown : Effect.succeed(completed))));
};

export const teardownManagedRuntime: NonNullable<HostMaintenanceContribution["teardown"]> = Effect.fn(
  "ProviderLando.teardownManagedRuntime",
)(function* (input) {
  const env = yield* HostEnvironment;
  const teardown = terminateOwnedRuntimeService(
    buildManagedRuntimeServiceSpec({ ...input.paths, platform: input.platform }),
    env === undefined ? {} : { env },
  );
  return yield* hostPlatformFamily(input.platform) === "linux"
    ? withRuntimeShutdownReceipt(input.stateStore, teardown)
    : teardown;
});
