import { makeResourceOwnershipStore } from "@lando/container-runtime/provider-assembly";
import { readCurrentEngine } from "@lando/sdk/engine-placement";
import type { AbsolutePath, AppId, EngineIdentity, ProviderId } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { type Context, Effect } from "effect";
import type { AppliedStateProvider } from "./applied-state-resolution.ts";
import type { makeProviderFactory } from "./make-provider.ts";
import { observeRuntime } from "./runtime-observation.ts";

type ProviderFactory = ReturnType<typeof makeProviderFactory>;

export const makeAppliedStateProvider = Effect.fnUntraced(function* (
  id: ProviderId,
  descriptor: Parameters<ProviderFactory>[0],
  services: {
    readonly makeProvider: ProviderFactory;
    readonly paths: Context.Service.Shape<typeof PathsService>;
  },
) {
  const { contribution, context } = descriptor;
  const resourceOwnership = contribution.resourceOwnership;
  const runtime = yield* Effect.cached(services.makeProvider(descriptor));
  const store = makeResourceOwnershipStore(id, context.stateStore);
  const engineIdentity = runtime.pipe(Effect.flatMap(readCurrentEngine));
  return {
    id,
    readEngineIdentity: engineIdentity,
    requiresStorageMarker: runtime.pipe(Effect.map((provider) => provider.readEngineIdentity !== undefined)),
    // Inventory is required on RuntimeProviderContribution; registry load already validates that.
    appliedStateInventory: contribution
      .appliedStateInventory(context)
      .pipe(Effect.provideService(PathsService, services.paths)),
    readAppliedPlanStrict: (appId: Parameters<typeof contribution.readAppliedPlanStrict>[1]) =>
      contribution
        .readAppliedPlanStrict(context, appId)
        .pipe(Effect.provideService(PathsService, services.paths)),
    ...(resourceOwnership === undefined
      ? {}
      : {
          resourceOwnership: (root: AbsolutePath) => resourceOwnership(context, root),
        }),
    ownershipGroups: (root: AbsolutePath) =>
      store.load(root).pipe(Effect.map((inventory) => inventory?.groups)),
    forgetForeignRecords: (
      root: AbsolutePath,
      appIds: ReadonlyArray<AppId>,
      engine: EngineIdentity | undefined,
      binding: "legacy" | "exact",
    ) => {
      const records = makeResourceOwnershipStore(id, context.stateStore, engine);
      return binding === "exact"
        ? records.forgetUnverifiedStorageRecords(root, appIds)
        : records.forgetForeign(root, appIds);
    },
    canCleanupOwnedResources: runtime.pipe(
      Effect.map((provider) => provider.cleanupOwnedResources !== undefined),
    ),
    isAvailable: runtime.pipe(
      Effect.flatMap((provider) =>
        observeRuntime(provider).pipe(
          Effect.flatMap((observation) =>
            observation.kind === "unavailable"
              ? observation.error === undefined
                ? Effect.succeed(false)
                : Effect.fail(observation.error)
              : Effect.succeed(true),
          ),
        ),
      ),
    ),
    runtimeOnline: runtime.pipe(
      Effect.flatMap((provider) => provider.getStatus),
      Effect.map((status) => status.state === "running"),
    ),
    runtimeStatus: runtime.pipe(Effect.flatMap((provider) => provider.getStatus)),
    list: (filter) => runtime.pipe(Effect.flatMap((provider) => provider.list(filter))),
    listVolumes: (filter) => runtime.pipe(Effect.flatMap((provider) => provider.listVolumes(filter))),
  } satisfies AppliedStateProvider;
});
