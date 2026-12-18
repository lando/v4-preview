import { mapFailures } from "@lando/sdk/command-result";
import { ProviderUnavailableError, StateStoreError, VolumeOperationError } from "@lando/sdk/errors";
import {
  type AppPlanBase,
  type DataStorePlan,
  type VolumeIdentity,
  type VolumeLocator,
  type VolumeRef,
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
import { Clock, Context, Effect, Exit } from "effect";

import type { PreparedRuntimeProvider } from "../providers/prepared.ts";
import { inUseHolders } from "./volume-delete-refusal.ts";
import { retireDeletedVolumeInitialization } from "./volume-initialization.ts";
import {
  type LocatedPlanVolume,
  coordinationFailure,
  isGlobalCache,
  keySetOf,
  locateCoordinatedVolumes,
  sameKeySet,
  sameVolumeLocation,
  uniqueByCoordinationKey,
  verifyLocatedVolumes,
} from "./volume-location.ts";

export interface VolumeCoordination {
  readonly locators: ReadonlyArray<VolumeLocator>;
  readonly verify: Effect.Effect<void, ProviderError>;
}

const ActiveLocatedVolumes = Context.Reference<ReadonlyArray<LocatedPlanVolume>>(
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
  pendingRootInit: ReadonlySet<string>,
): VolumeLockMode => {
  if (
    sharedCaches &&
    isGlobalCache(store) &&
    locatorIsPresent(locator) &&
    !pendingRootInit.has(locator.coordinationKey)
  )
    return "shared";
  return "exclusive";
};

/** Global caches whose current generation still needs root initialization require an exclusive hold. */
const pendingGlobalCacheRootInitKeys = Effect.fnUntraced(function* (
  volumes: ReadonlyArray<LocatedPlanVolume>,
  stateStore: StateStoreShape,
  sharedCaches: boolean,
) {
  const pending = new Set<string>();
  if (!sharedCaches) return pending;
  for (const volume of volumes) {
    if (
      !isGlobalCache(volume.store) ||
      !locatorIsPresent(volume.locator) ||
      volume.locator.identity === undefined
    )
      continue;
    const record = yield* readVolumeInitialization(stateStore, volume.locator.coordinationKey);
    if (volumeNeedsRootInitialization(record, volume.locator.identity)) {
      pending.add(volume.locator.coordinationKey);
    }
  }
  return pending;
});

/**
 * Destroy and superseded retirement only coordinate global caches when deleting them.
 */
export const cachePolicyForTeardown = (options: { readonly purgeCaches?: boolean }): "purge" | undefined =>
  options.purgeCaches === true ? "purge" : undefined;

const lockRequestsFor = (
  volumes: ReadonlyArray<LocatedPlanVolume>,
  sharedCaches: boolean,
  pendingRootInit: ReadonlySet<string>,
): ReadonlyArray<VolumeLockRequest> =>
  volumes.map((volume) => ({
    key: volume.locator.coordinationKey,
    name: volume.locator.nativeName,
    ...(volume.tier === undefined ? {} : { tier: volume.tier }),
    mode: volumeLockModeFor(volume.store, volume.locator, sharedCaches, pendingRootInit),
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

const removalFailure = (
  providerId: string,
  ref: VolumeRef,
  detail: string,
  remediation = "Inspect the current volume and resolve the concurrent storage change.",
) =>
  new VolumeOperationError({
    providerId,
    operation: "removeVolume",
    store: ref.store,
    message: `Storage of ${ref.store}: ${detail}`,
    remediation,
  });

const rebindVolume = (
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

/**
 * Rechecks every generation under the caller's exclusive locks before deleting any volume.
 * The delete stays interruptible; recording its return does not.
 * The body runs with bindings updated to reflect the observed absences.
 */
export const withHeldVolumesRemoved = Effect.fn("Lifecycle.withHeldVolumesRemoved")(function* <
  A,
  E,
  R,
>(input: {
  readonly provider: Pick<RuntimeProviderShape, "id" | "locateVolume" | "removeVolume">;
  readonly volumes: ReadonlyArray<{ readonly ref: VolumeRef; readonly generation: string }>;
  /** Stores a fresh proof found absent; their bindings are rebound before anything is applied. */
  readonly absent?: ReadonlyArray<VolumeRef>;
  readonly beforeRemove: (ref: VolumeRef) => Effect.Effect<void>;
  /** Runs inside the uninterruptible section immediately before the provider delete is dispatched. */
  readonly onAttempt?: (ref: VolumeRef) => Effect.Effect<void>;
  readonly onInUse?: (ref: VolumeRef) => Effect.Effect<void>;
  readonly recordRemoval: (ref: VolumeRef) => Effect.Effect<void>;
  readonly body: Effect.Effect<A, E, R>;
}): Effect.fn.Return<A, E | ProviderError, R> {
  const { provider } = input;
  const active = yield* ActiveLocatedVolumes;
  const held = yield* heldVolumeLocks;
  const proven: Array<{
    readonly ref: VolumeRef;
    readonly generation: string;
    readonly binding: LocatedPlanVolume;
    readonly identity: VolumeIdentity;
  }> = [];
  const heldBinding = Effect.fnUntraced(function* (target: VolumeRef) {
    const binding = active.find(
      ({ ref }) => ref.app === target.app && ref.store === target.store && ref.scope === target.scope,
    );
    if (binding === undefined)
      return yield* removalFailure(provider.id, target, "is not bound to the current volume coordination.");
    if (
      !holdsVolumeLock(held, {
        key: binding.locator.coordinationKey,
        name: binding.locator.nativeName,
        mode: "exclusive",
      })
    )
      return yield* removalFailure(
        provider.id,
        target,
        "must be held exclusively before deletion or rebinding.",
        "Run the deletion inside the lifecycle volume coordination that holds the physical-volume lock.",
      );
    return binding;
  });
  const observeHeld = Effect.fnUntraced(function* (binding: LocatedPlanVolume) {
    const locator = yield* provider.locateVolume(binding.ref);
    if (!sameVolumeLocation(binding.locator, locator))
      return yield* removalFailure(
        provider.id,
        binding.ref,
        "changed its native name or physical coordination key.",
      );
    return locator;
  });
  const proveGeneration = Effect.fnUntraced(function* (binding: LocatedPlanVolume, generation: string) {
    const current = yield* observeHeld(binding);
    if (current.presence === "absent") return { absent: current } as const;
    const identity = current.identity;
    if (
      current.presence !== "present" ||
      identity === undefined ||
      !sameVolumeLocation(binding.locator, identity) ||
      identity.generation !== generation
    )
      return yield* removalFailure(provider.id, binding.ref, "changed since it was proven.");
    return { identity } as const;
  });
  let bindings = active;
  for (const volume of input.volumes) {
    const binding = yield* heldBinding(volume.ref);
    const observed = yield* proveGeneration(binding, volume.generation);
    if ("absent" in observed) {
      const identity = binding.locator.identity;
      if (identity !== undefined && identity.generation === volume.generation)
        yield* retireDeletedVolumeInitialization(identity);
      bindings = rebindVolume(bindings, binding, volume.ref, observed.absent);
    } else proven.push({ ...volume, binding, identity: observed.identity });
  }

  // A store that was present at admission and is gone now keeps a present binding, and apply
  // would refuse it after services stopped. Re-observe it absent and rebind under the same hold.
  for (const ref of input.absent ?? []) {
    const binding = yield* heldBinding(ref);
    const observed = yield* observeHeld(binding);
    if (observed.presence !== "absent")
      return yield* removalFailure(
        provider.id,
        ref,
        "is no longer absent as it was proven; nothing was deleted.",
      );
    bindings = rebindVolume(bindings, binding, ref, observed);
  }
  for (const volume of proven) {
    // Narration may block on observers, so it runs before the uninterruptible section. Only the
    // attempt record, the delete dispatch, and ledger update are protected:
    // an attempt the provider committed but never answered is reported as possibly deleted.
    yield* input.beforeRemove(volume.ref);
    const observed = yield* proveGeneration(volume.binding, volume.generation);
    if ("absent" in observed) {
      yield* retireDeletedVolumeInitialization(volume.identity);
      bindings = rebindVolume(bindings, volume.binding, volume.ref, observed.absent);
      continue;
    }
    yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        yield* input.onAttempt?.(volume.ref) ?? Effect.void;
        const deletion = yield* Effect.exit(restore(provider.removeVolume(volume.ref, volume.generation)));
        if (Exit.isFailure(deletion)) {
          if (inUseHolders(deletion.cause) !== undefined) {
            yield* input.onInUse?.(volume.ref) ?? Effect.void;
          }
          return yield* Effect.failCause(deletion.cause);
        }
        yield* input.recordRemoval(volume.ref);
      }),
    );
    yield* retireDeletedVolumeInitialization(observed.identity);
    const absent = yield* observeHeld(volume.binding);
    if (absent.presence !== "absent")
      return yield* removalFailure(
        provider.id,
        volume.ref,
        "is still present after its delete returned.",
        "Inspect the volume; another process may have recreated it.",
      );
    bindings = rebindVolume(bindings, volume.binding, volume.ref, absent);
  }
  return yield* input.body.pipe(Effect.provideService(ActiveLocatedVolumes, bindings));
});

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
    const pendingRootInit = yield* pendingGlobalCacheRootInitKeys(located, input.stateStore, sharedCaches);
    const requests = lockRequestsFor(located, sharedCaches, pendingRootInit);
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
        const freshPendingRootInit = yield* pendingGlobalCacheRootInitKeys(
          fresh,
          input.stateStore,
          sharedCaches,
        );
        const currentHolds = yield* heldVolumeLocks;
        if (
          !sameKeySet(keySetOf(located), keySetOf(fresh)) ||
          !lockRequestsFor(fresh, sharedCaches, freshPendingRootInit).every(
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
