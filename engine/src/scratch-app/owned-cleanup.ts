import { volumeRemovalEngine } from "@lando/container-runtime/volume-removal-engine";
import { causeRemediation, mapFailures } from "@lando/sdk/command-result";
import { ScratchAppError } from "@lando/sdk/errors";
import {
  AppId,
  type AppPlanBase,
  type ResourceOwnership,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";
import { type RuntimeProviderShape, StateStore } from "@lando/sdk/services";
import { withPhysicalVolumeLocks } from "@lando/state-store/volume-lock";
import { Effect, Option } from "effect";
import { isGlobalCache, sameVolumeLocation } from "../lifecycle/volume-location.ts";
import { settleAbsentVolume } from "../lifecycle/volume-removal.ts";
import { prepareOwnedResourceCleanupFrom } from "../operations/owned-resource-teardown.ts";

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

// Shared caches outlive the scratch, so only its inventory member goes.
const cleanupInventory = Effect.fnUntraced(function* (
  ownership: ResourceOwnership,
  ownerId: AppId,
  keepVolumes: boolean,
  explicit: boolean,
) {
  // Only an explicit scratch destroy decides another engine's records; a gc pass, a reap after a
  // failed acquire, and poweroff all keep them, exactly as they keep a user app's.
  const cleanup = yield* prepareOwnedResourceCleanupFrom(
    [ownership],
    ownership.appRoot,
    {
      volumes: !keepVolumes,
      releaseCaches: true,
    },
    {
      owner: { kind: "scratch", id: ownerId },
      ...(explicit ? { forgetForeign: true } : {}),
    },
  );
  return (yield* cleanup).skipped ?? [];
});

/** Returns what the provider left in place. */
export const cleanupScratchOwnedState = Effect.fn("ScratchApp.cleanupOwnedState")(
  function* (input: {
    readonly plan: AppPlanBase;
    readonly provider: RuntimeProviderShape;
    readonly keepVolumes: boolean;
    /** A `scratch:destroy` the user asked for, which owns another engine's records for this id. */
    readonly explicit: boolean;
  }) {
    const { plan, provider, keepVolumes, explicit } = input;
    const ownerRoot = plan.identity?.appRoot ?? plan.root;
    const skipped =
      provider.cleanupOwnedResources === undefined
        ? []
        : yield* cleanupInventory(
            {
              appRoot: ownerRoot,
              ownerKey: planAppIdentity(plan).ownerKey,
              providerId: plan.provider,
              appIds: [plan.id],
            },
            plan.id,
            keepVolumes,
            explicit,
          );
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
 * A planless teardown's only record of what a scratch still owns is its inventories; each is
 * cleaned up for that scratch id alone, even where it shares a root with another app. Returns what
 * the providers left in place.
 */
export const cleanupScratchInventory = Effect.fn("ScratchApp.cleanupInventory")(
  function* (input: {
    readonly id: string;
    readonly ownership: ReadonlyArray<ResourceOwnership>;
    readonly keepVolumes: boolean;
    readonly explicit: boolean;
  }) {
    const id = AppId.make(input.id);
    const owned = input.ownership.filter((hints) => hints.appIds.includes(id));
    const skipped = yield* Effect.forEach(owned, (hints) =>
      cleanupInventory({ ...hints, appIds: [id] }, id, input.keepVolumes, input.explicit),
    );
    return skipped.flat();
  },
  (effect) => effect.pipe(mapFailures(scratchCleanupError)),
);
