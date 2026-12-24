import { mapFailures } from "@lando/sdk/command-result";
import { ProviderUnavailableError, StateStoreError } from "@lando/sdk/errors";
import {
  type AppPlanBase,
  type DataStorePlan,
  type VolumeCreationFact,
  type VolumeLocator,
  type VolumeRef,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";
import {
  type ProviderError,
  type RuntimeProviderShape,
  type StateStoreShape,
  physicalVolumeLockKey,
} from "@lando/sdk/services";
import {
  readVolumeInitialization,
  volumeNeedsRootInitialization,
} from "@lando/state-store/volume-initialization";
import {
  type VolumeLockMode,
  type VolumeLockRequest,
  heldVolumeLocks,
  holdsVolumeLock,
  physicalVolumeLockDeadline,
  withPhysicalVolumeLocks,
} from "@lando/state-store/volume-lock";
import { readVolumePublication } from "@lando/state-store/volume-publication";
import { Clock, Context, Effect } from "effect";

import type { PreparedRuntimeProvider } from "../providers/prepared.ts";
import {
  type LocatedPlanVolume,
  coordinationFailure,
  isGlobalCache,
  keySetOf,
  locateCoordinatedVolumes,
  sameKeySet,
  uniqueByCoordinationKey,
  verifyLocatedVolumes,
} from "./volume-location.ts";

export interface VolumeCoordination {
  readonly locators: ReadonlyArray<VolumeLocator>;
  readonly verify: Effect.Effect<void, ProviderError>;
}

export const ActiveLocatedVolumes = Context.Reference<ReadonlyArray<LocatedPlanVolume>>(
  "@lando/engine/ActiveLocatedVolumes",
  {
    defaultValue: (): ReadonlyArray<LocatedPlanVolume> => [],
  },
);

/** Proven present: explicit present, or identity with no absent proof. */
const locatorIsPresent = (locator: VolumeLocator): boolean =>
  locator.presence === "present" || (locator.presence !== "absent" && locator.identity !== undefined);

type CachePolicy = "apply" | "purge";
type VolumeProvider = Pick<RuntimeProviderShape, "id" | "locateVolume"> & {
  readonly capabilities?: Pick<RuntimeProviderShape["capabilities"], "serializesVolumeCopyUp">;
};

const volumeLockModeFor = (
  store: Pick<DataStorePlan, "scope" | "kind">,
  locator: VolumeLocator,
  sharedCaches: boolean,
  exclusiveCaches: ReadonlySet<string>,
): VolumeLockMode => {
  if (
    sharedCaches &&
    isGlobalCache(store) &&
    locatorIsPresent(locator) &&
    !exclusiveCaches.has(locator.coordinationKey)
  )
    return "shared";
  return "exclusive";
};

/** Global caches that still need root initialization or have an interrupted restore need an exclusive hold. */
const exclusiveGlobalCacheKeys = Effect.fnUntraced(function* (
  volumes: ReadonlyArray<LocatedPlanVolume>,
  stateStore: StateStoreShape,
  sharedCaches: boolean,
) {
  const exclusive = new Set<string>();
  if (!sharedCaches) return exclusive;
  for (const volume of volumes) {
    const { coordinationKey, identity } = volume.locator;
    if (!isGlobalCache(volume.store) || !locatorIsPresent(volume.locator)) continue;
    if ((yield* readVolumePublication(stateStore, coordinationKey)) !== null) {
      exclusive.add(coordinationKey);
      continue;
    }
    if (identity === undefined) continue;
    const record = yield* readVolumeInitialization(stateStore, coordinationKey);
    if (volumeNeedsRootInitialization(record, identity)) exclusive.add(coordinationKey);
  }
  return exclusive;
});

/**
 * Destroy and superseded retirement only coordinate global caches when deleting them.
 */
export const cachePolicyForTeardown = (options: { readonly purgeCaches?: boolean }): "purge" | undefined =>
  options.purgeCaches === true ? "purge" : undefined;

const lockRequestsFor = (
  volumes: ReadonlyArray<LocatedPlanVolume>,
  sharedCaches: boolean,
  exclusiveCaches: ReadonlySet<string>,
): ReadonlyArray<VolumeLockRequest> =>
  volumes.map((volume) => ({
    key: volume.locator.coordinationKey,
    name: volume.locator.nativeName,
    ...(volume.tier === undefined ? {} : { tier: volume.tier }),
    mode: volumeLockModeFor(volume.store, volume.locator, sharedCaches, exclusiveCaches),
    resource: `volume ${volume.locator.nativeName}`,
  }));

export const verifyActiveVolumeCoordination = (
  provider: Pick<RuntimeProviderShape, "id" | "locateVolume">,
  allowedAbsent?: (volume: LocatedPlanVolume) => boolean,
): Effect.Effect<void, ProviderError> =>
  ActiveLocatedVolumes.pipe(
    Effect.flatMap((volumes) => verifyLocatedVolumes(volumes, provider, allowedAbsent)),
  );

export const coordinatedServiceVolume = (plan: AppPlanBase, store: string) =>
  ActiveLocatedVolumes.pipe(
    Effect.map((volumes) => {
      const app = planDataId(plan);
      return volumes.find(({ ref }) => ref.app === app && ref.scope === "service" && ref.store === store)
        ?.locator;
    }),
  );

/** The binding of `store` in any scope, as the active coordination currently observes it. */
export const coordinatedVolume = (plan: AppPlanBase, store: string) =>
  ActiveLocatedVolumes.pipe(
    Effect.map((volumes) => {
      const app = planDataId(plan);
      return volumes.find(({ ref }) => ref.app === app && ref.store === store)?.locator;
    }),
  );

export const rebindVolume = (
  bindings: ReadonlyArray<LocatedPlanVolume>,
  binding: LocatedPlanVolume,
  ref: VolumeRef,
  locator: VolumeLocator,
): ReadonlyArray<LocatedPlanVolume> =>
  bindings.map((candidate) =>
    candidate.locator.coordinationKey === binding.locator.coordinationKey &&
    candidate.ref.app === ref.app &&
    candidate.ref.store === ref.store &&
    candidate.ref.scope === ref.scope
      ? { ...candidate, locator }
      : candidate,
  );

/** A later apply under the same admission lock must verify the generation just created, not
 * the original absence or an arbitrary fresh observation of a potentially replaced volume. */
export const bindCreatedVolumes = (
  bindings: readonly LocatedPlanVolume[],
  plan: AppPlanBase,
  created: readonly VolumeCreationFact[],
): readonly LocatedPlanVolume[] => {
  const owner = planAppIdentity(plan).appRoot;
  const app = planDataId(plan);
  return bindings.map((binding) => {
    const { locator, ref } = binding;
    if (ref.app !== app || locator.identity !== undefined) return binding;
    const fact = created.find(
      (entry) => entry.nativeName === locator.nativeName && entry.ownerRoot === owner,
    );
    if (fact === undefined) return binding;
    return {
      ...binding,
      locator: {
        ...locator,
        presence: "present",
        identity: { ...fact, coordinationKey: locator.coordinationKey, origin: "created" },
      },
    };
  });
};

export const withPlanVolumeCoordination = Effect.fn("Lifecycle.withPlanVolumeCoordination")(function* <
  A,
  E,
  R,
>(input: {
  readonly plan: AppPlanBase;
  readonly additionalPlans?: ReadonlyArray<AppPlanBase>;
  readonly provider: VolumeProvider;
  readonly stateStore: StateStoreShape;
  readonly cachePolicy?: CachePolicy | undefined;
  /** Stores whose ownership mismatch the caller's own proof refuses after coordination. */
  readonly ownershipTolerantStores?: ReadonlySet<string> | undefined;
  readonly body: (coordination: VolumeCoordination) => Effect.Effect<A, E, R>;
}): Effect.fn.Return<A, E | ProviderError | StateStoreError, R> {
  const sharedCaches =
    input.cachePolicy === "apply" && input.provider.capabilities?.serializesVolumeCopyUp === true;
  const deadline = yield* physicalVolumeLockDeadline;
  const held = yield* heldVolumeLocks;
  const active = yield* ActiveLocatedVolumes;
  const boundAtAdmission = (volume: LocatedPlanVolume) =>
    active.find(
      ({ ref }) =>
        ref.app === volume.ref.app && ref.store === volume.ref.store && ref.scope === volume.ref.scope,
    );
  const runBody = (
    volumes: ReadonlyArray<LocatedPlanVolume>,
    body: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> => body.pipe(Effect.provideService(ActiveLocatedVolumes, volumes));

  // Re-observe after acquire; if the locked key set changed, release and retry.
  while (true) {
    const located = yield* locateCoordinatedVolumes(input, input.provider);
    if (input.cachePolicy === "apply") {
      for (const volume of located) {
        const expected = boundAtAdmission(volume);
        if (expected !== undefined && expected.locator.coordinationKey !== volume.locator.coordinationKey) {
          return yield* coordinationFailure(
            input.provider.id,
            `Volume ${expected.locator.nativeName} changed during lifecycle coordination.`,
          );
        }
      }
    }
    const exclusiveCaches = yield* exclusiveGlobalCacheKeys(located, input.stateStore, sharedCaches);
    const requests = lockRequestsFor(located, sharedCaches, exclusiveCaches);
    const coordination = (volumes: ReadonlyArray<LocatedPlanVolume>): VolumeCoordination => ({
      locators: volumes.map((volume) => volume.locator),
      verify: verifyLocatedVolumes(
        input.cachePolicy === "apply" ? volumes.map((volume) => boundAtAdmission(volume) ?? volume) : volumes,
        input.provider,
      ),
    });

    if (input.cachePolicy !== "apply" && requests.every((request) => holdsVolumeLock(held, request))) {
      const bound = uniqueByCoordinationKey([...active, ...located]);
      return yield* runBody(
        bound,
        input.body(
          coordination(
            bound.filter((volume) =>
              requests.some((request) => request.key === volume.locator.coordinationKey),
            ),
          ),
        ),
      );
    }

    // A nested phase whose plan adds volumes takes only the new keys (volume-lock
    // enforces order and mode upgrades). Post-lock bindings merge already-active volumes.
    const outcome = yield* withPhysicalVolumeLocks(
      input.stateStore,
      requests,
      Effect.gen(function* () {
        const fresh = yield* locateCoordinatedVolumes(input, input.provider);
        const freshExclusiveCaches = yield* exclusiveGlobalCacheKeys(fresh, input.stateStore, sharedCaches);
        const currentHolds = yield* heldVolumeLocks;
        if (
          !sameKeySet(keySetOf(located), keySetOf(fresh)) ||
          !lockRequestsFor(fresh, sharedCaches, freshExclusiveCaches).every(
            (request) =>
              holdsVolumeLock(currentHolds, request) &&
              (held.has(request.key) ||
                request.mode === "exclusive" ||
                currentHolds.get(request.key)?.mode === "shared"),
          )
        ) {
          return { _tag: "retry" as const };
        }
        const bound = uniqueByCoordinationKey([...active, ...fresh]);
        const result = yield* runBody(bound, input.body(coordination(uniqueByCoordinationKey(fresh))));
        return { _tag: "done" as const, result };
      }),
      deadline,
    );

    if (outcome._tag === "done") return outcome.result;
    if ((yield* Clock.monotonicTimeNanos) >= deadline.expiresAt) {
      const resource = `volumes for ${input.plan.id}`;
      return yield* new StateStoreError({
        reason: "lock",
        lockFailure: "timeout",
        operation: "coordinateVolume",
        path: physicalVolumeLockKey(requests[0]?.key ?? input.plan.id),
        resource,
        timeoutMs: deadline.timeoutMs,
        message: `Timed out coordinating ${resource} after ${deadline.timeoutMs} ms.`,
        remediation: "Wait for the concurrent volume operation to finish, then retry.",
      });
    }
  }
});

export const adoptPlanDataRoot = (
  provider: Pick<RuntimeProviderShape, "id" | "adoptDataRoot">,
  plan: AppPlanBase,
  stateStore: StateStoreShape,
) =>
  provider.adoptDataRoot?.(plan, (key) =>
    readVolumeInitialization(stateStore, key).pipe(
      Effect.map((record) => record?.identity.generation),
      mapFailures(
        (cause) =>
          new ProviderUnavailableError({
            providerId: provider.id,
            operation: "data-root-adoption",
            message: "Cannot read the volume initialization witness.",
            remediation: "Repair the local volume initialization state and try again.",
            cause,
          }),
      ),
    ),
  ) ?? Effect.void;

/** Launch work must prepare the runtime before volume discovery acquires its locks. */
export const withLaunchVolumeCoordination = Effect.fn("Lifecycle.withLaunchVolumeCoordination")(function* <
  A,
  E,
  R,
>(input: {
  readonly plan: AppPlanBase;
  readonly additionalPlans?: ReadonlyArray<AppPlanBase>;
  readonly provider: PreparedRuntimeProvider;
  readonly stateStore: StateStoreShape;
  readonly ownershipTolerantStores?: ReadonlySet<string> | undefined;
  readonly body: (coordination: VolumeCoordination) => Effect.Effect<A, E, R>;
}) {
  yield* adoptPlanDataRoot(input.provider, input.plan, input.stateStore);
  return yield* withPlanVolumeCoordination(input);
});
