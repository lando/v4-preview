import { volumeRemovalEngine } from "@lando/container-runtime/volume-removal-engine";
import { causeRemediation, mapFailures } from "@lando/sdk/command-result";
import { isPodmanStorageIdentity } from "@lando/sdk/engine-placement";
import { ScratchAppError } from "@lando/sdk/errors";
import {
  AppId,
  type AppPlanBase,
  type AppliedAppPlan,
  type EngineIdentity,
  type ProviderId,
  type ResourceOwnership,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";
import { RuntimeProviderRegistry, type RuntimeProviderShape, StateStore } from "@lando/sdk/services";
import { withPhysicalVolumeLocks } from "@lando/state-store/volume-lock";
import { Effect, Option } from "effect";
import { isGlobalCache, sameVolumeLocation } from "../lifecycle/volume-location.ts";
import { settleAbsentVolume } from "../lifecycle/volume-removal.ts";
import { hasConnectedInventory } from "../operations/connected-inventory.ts";
import { prepareOwnedResourceTeardown } from "../operations/owned-resource-teardown.ts";
import { checkOwnedRecordsRetirement, unknownStorageRetirement } from "../operations/ownership-retirement.ts";
import { ownershipMismatch } from "../providers/app-plan-identity.ts";

const scratchCleanupError = (cause: unknown): ScratchAppError =>
  cause instanceof ScratchAppError
    ? cause
    : new ScratchAppError({
        operation: "destroy",
        message: "Unable to retire scratch ownership or volume initialization records.",
        cause,
        remediation:
          causeRemediation(cause) ?? "Repair the provider or volume state, then run the same command again.",
      });

/** Returns what the provider left in place. */
export const cleanupScratchOwnedState = Effect.fn("ScratchApp.cleanupOwnedState")(
  function* (input: {
    readonly plan: AppPlanBase;
    readonly provider: RuntimeProviderShape;
    readonly keepVolumes: boolean;
    /** A `scratch:destroy` the user asked for, which owns another engine's records for this id. */
    readonly explicit: boolean;
    readonly prepared?: Pick<Effect.Success<ReturnType<typeof prepareScratchInventory>>, "finish">;
  }) {
    const { plan, provider, keepVolumes, explicit } = input;
    const ownerRoot = plan.identity?.appRoot ?? plan.root;
    const inventory =
      input.prepared ??
      (provider.cleanupOwnedResources === undefined
        ? undefined
        : yield* prepareScratchInventory({
            id: plan.id,
            keepVolumes,
            explicit,
            ownership: [
              {
                appRoot: ownerRoot,
                ownerKey: planAppIdentity(plan).ownerKey,
                providerId: plan.provider,
                appIds: [plan.id],
              },
            ],
          }));
    const skipped = inventory === undefined ? [] : yield* inventory.finish;
    if (keepVolumes) return skipped;
    const store = yield* Effect.serviceOption(StateStore);
    if (Option.isNone(store)) return skipped;
    for (const plannedStore of plan.stores) {
      if (isGlobalCache(plannedStore)) continue;
      const ref = {
        app: planDataId(plan),
        store: plannedStore.name,
        scope: plannedStore.scope,
      };
      const locator = yield* provider.locateVolume(ref).pipe(Effect.catch(() => Effect.succeed(undefined)));
      // A volume the cleanup skipped or refused keeps its receipt; only proven absence retires it.
      if (locator === undefined || locator.presence !== "absent") continue;
      yield* withPhysicalVolumeLocks(
        store.value,
        [
          {
            key: locator.coordinationKey,
            name: locator.nativeName,
            mode: "exclusive",
            resource: `volume ${locator.nativeName}`,
          },
        ],
        Effect.gen(function* () {
          const volume = { ...locator, ownerRoot };
          const engine = yield* volumeRemovalEngine(provider.id, volume);
          const read = provider.locateVolume(ref);
          const fresh = yield* engine.refusal
            ? read.pipe(engine.observe)
            : read.pipe(Effect.catch(() => Effect.succeed(undefined)));
          if (fresh?.presence !== "absent" || !sameVolumeLocation(locator, fresh)) return;
          yield* engine.settle("absent", settleAbsentVolume(volume));
        }),
      );
    }
    return skipped;
  },
  (effect) => effect.pipe(mapFailures(scratchCleanupError)),
);

/**
 * Each inventory is scoped to this scratch ID. Shared caches outlive it, and only explicit
 * destroy may retire another engine's records. The orphan scanner must use that same decision.
 */
export const prepareScratchInventory = Effect.fn("ScratchApp.prepareInventory")(
  function* (input: {
    readonly id: string;
    readonly ownership: ReadonlyArray<ResourceOwnership>;
    readonly keepVolumes: boolean;
    readonly explicit: boolean;
  }) {
    const id = AppId.make(input.id);
    const owned = input.ownership.filter((hints) => hints.appIds.includes(id));
    const prepared = yield* Effect.forEach(owned, (hints) =>
      prepareOwnedResourceTeardown(
        [{ ...hints, appIds: [id] }],
        hints.appRoot,
        { volumes: !input.keepVolumes, releaseCaches: true },
        {
          owner: { kind: "scratch", id },
          ...(input.explicit ? { forgetForeign: true } : {}),
        },
      ).pipe(
        Effect.map(({ recordOnly, storageFor, ...teardown }) => ({
          ...teardown,
          storage: storageFor(hints.providerId),
          excludedProvider: recordOnly(hints.providerId, id) ? hints.providerId : undefined,
        })),
      ),
    );
    const recordOnlyProviders: ReadonlySet<ProviderId> = new Set(
      prepared.flatMap(({ excludedProvider }) => (excludedProvider === undefined ? [] : [excludedProvider])),
    );
    return {
      recordOnlyProviders,
      storageFor: (providerId: ProviderId) =>
        prepared.find(({ storage }) => storage?.providerId === providerId)?.storage,
      recordOnly:
        prepared.length > 0 && prepared.every(({ excludedProvider }) => excludedProvider !== undefined),
      finish: Effect.forEach(prepared, ({ forget, cleanup }) =>
        forget.pipe(
          Effect.andThen(cleanup),
          Effect.map(({ skipped }) => skipped ?? []),
        ),
      ).pipe(
        Effect.map((skipped) => skipped.flat()),
        mapFailures(scratchCleanupError),
      ),
    };
  },
  (effect) => effect.pipe(mapFailures(scratchCleanupError)),
);

/** Classify only the inventory of the already selected scratch owner. */
export const prepareExplicitAppliedScratchInventory = Effect.fnUntraced(function* (input: {
  readonly plan: AppliedAppPlan;
  readonly provider: RuntimeProviderShape;
  readonly keepVolumes: boolean;
  readonly placement:
    | { readonly kind: "connected" }
    | { readonly kind: "retiring"; readonly current: EngineIdentity | undefined };
}) {
  const { plan, provider, placement } = input;
  const registry = yield* RuntimeProviderRegistry;
  const { appRoot: root, ownerKey } = planAppIdentity(plan);
  const appIds = [plan.id];
  const identity = placement.kind === "connected" ? plan.engineIdentity : placement.current;
  if (placement.kind === "retiring") {
    yield* checkOwnedRecordsRetirement({ providerId: plan.provider, root, appIds, current: identity });
    if (provider.readEngineIdentity === undefined || !isPodmanStorageIdentity(identity)) return undefined;
    const summary = yield* registry.resourceOwnership?.(plan.provider, root) ?? Effect.succeed(undefined);
    if (summary !== undefined) {
      const mismatch = ownershipMismatch(summary, plan.provider, root);
      if (mismatch !== undefined) return yield* mismatch;
    }
    if (!(yield* hasConnectedInventory({ providerId: plan.provider, root, appId: plan.id, identity })))
      return undefined;
  } else if (provider.cleanupOwnedResources === undefined) {
    return undefined;
  }
  const storage =
    provider.readEngineIdentity !== undefined && isPodmanStorageIdentity(identity)
      ? { providerId: plan.provider, identity }
      : undefined;
  // Use the same provider handle that proved placement, not a newly selected client.
  const teardown = yield* prepareOwnedResourceTeardown(
    [{ appRoot: root, ownerKey, providerId: plan.provider, appIds }],
    root,
    { volumes: !input.keepVolumes, releaseCaches: true },
    { owner: { kind: "scratch", id: plan.id }, forgetForeign: true, priorStorage: () => storage },
  ).pipe(
    Effect.provideService(RuntimeProviderRegistry, { ...registry, select: () => Effect.succeed(provider) }),
  );
  if (placement.kind === "retiring" && teardown.recordOnly(plan.provider, plan.id))
    return yield* unknownStorageRetirement(plan.provider);
  return {
    ...teardown,
    storage,
    finish: teardown.cleanup.pipe(
      Effect.map(({ skipped }) => skipped ?? []),
      mapFailures(scratchCleanupError),
    ),
  };
});
