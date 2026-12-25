import { volumeInUseMessage, volumeInUseRemediation } from "@lando/container-runtime/ephemeral-data-helpers";
import { ProviderUnavailableError, VolumeOperationError } from "@lando/sdk/errors";
import type { AbsolutePath, VolumeIdentity, VolumeRef, VolumeRemovalOutcome } from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import {
  type ProviderError,
  type RuntimeProviderShape,
  StateStore,
  type StateStoreShape,
  VolumeReceipts,
} from "@lando/sdk/services";
import { databaseMigrationUnsettled, settleDatabaseMigration } from "@lando/state-store/database-migration";
import { readVolumeInitialization, volumeInitialization } from "@lando/state-store/volume-initialization";
import {
  heldVolumeLocks,
  holdsVolumeLock,
  requireExclusiveVolumeLock,
  withPhysicalVolumeLocks,
} from "@lando/state-store/volume-lock";
import { readVolumePublication, volumePublication } from "@lando/state-store/volume-publication";
import { Effect, Exit, Layer, Option } from "effect";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { forgetCreatedVolume } from "./created-volumes.ts";
import { ActiveLocatedVolumes, activeLocatedVolumes, rebindVolume } from "./volume-coordination.ts";
import { sameVolumeLocation } from "./volume-location.ts";

/**
 * Forgets an interrupted restore or data migration of a volume that is gone. A record that stays is
 * harmless: the next start clears it.
 */
const forgetInterruptedRestore = Effect.fnUntraced(
  function* (
    store: StateStoreShape,
    volume: { readonly coordinationKey: string; readonly nativeName: string },
  ) {
    const { coordinationKey, nativeName } = volume;
    if (yield* databaseMigrationUnsettled(store, nativeName))
      yield* settleDatabaseMigration(store, { coordinationKey, nativeName });
    if ((yield* readVolumePublication(store, coordinationKey)) === null) return;
    const hold = yield* requireExclusiveVolumeLock(coordinationKey, "volume-publication.retire");
    yield* (yield* volumePublication(store, coordinationKey)).retire(hold);
  },
  Effect.catch((cause) =>
    Effect.logWarning("Could not clear what was recorded about a deleted volume.", cause),
  ),
);

/** The one function that retires a receipt. Best effort; warns
 *  LANDO_VOLUME_INITIALIZATION_RETIRE_FAILED when the store refuses. */
export const settleGoneVolume = Effect.fn("Lifecycle.settleGoneVolume")(function* (identity: VolumeIdentity) {
  const warnRetireFailed = () =>
    publishCommandWarnings([
      {
        code: "LANDO_VOLUME_INITIALIZATION_RETIRE_FAILED",
        message: `Could not retire the initialization receipt for deleted volume ${identity.nativeName}.`,
        context: { volume: identity.nativeName },
      },
    ]);
  const store = yield* Effect.serviceOption(StateStore);
  if (Option.isNone(store)) return yield* warnRetireFailed();
  yield* forgetInterruptedRestore(store.value, identity);
  const retired = yield* volumeInitialization(store.value, identity).pipe(
    Effect.flatMap((initialization) => initialization.retire),
    Effect.catch(() => Effect.succeed(false)),
  );
  if (retired) return;
  yield* warnRetireFailed();
});

/** A volume is gone and its generation is unknown: retire the receipt recorded under its key
 *  only when it names this volume and owner root. */
export const settleAbsentVolume = Effect.fn("Lifecycle.settleAbsentVolume")(function* (volume: {
  readonly coordinationKey: string;
  readonly nativeName: string;
  readonly ownerRoot: AbsolutePath;
}) {
  const store = yield* Effect.serviceOption(StateStore);
  if (Option.isNone(store)) return;
  yield* forgetInterruptedRestore(store.value, volume);
  const recorded = yield* readVolumeInitialization(store.value, volume.coordinationKey).pipe(
    Effect.catch(() => Effect.succeed(null)),
  );
  if (
    recorded === null ||
    recorded.identity.nativeName !== volume.nativeName ||
    recorded.identity.ownerRoot !== volume.ownerRoot
  )
    return;
  yield* settleGoneVolume(recorded.identity);
});

/** The provider-side port that settles volume initialization receipts under its delete lock. */
export const volumeReceiptsLayer = Layer.succeed(
  VolumeReceipts,
  VolumeReceipts.of({
    settleGone: settleGoneVolume,
    settleAbsent: settleAbsentVolume,
  }),
);

type VolumeRemovalHolder = Extract<VolumeRemovalOutcome, { readonly outcome: "in-use" }>["holders"][number];

export const volumeInUseFailure = (
  providerId: string,
  ref: VolumeRef,
  holders: ReadonlyArray<VolumeRemovalHolder>,
) => {
  const redactor = createRedactor("secrets", { values: [] });
  return new VolumeOperationError({
    providerId,
    operation: "removeVolume",
    store: ref.store,
    message: volumeInUseMessage(
      "The container engine couldn't remove the storage volume because it is in use.",
      holders,
      undefined,
      redactor,
    ),
    remediation: volumeInUseRemediation(redactor),
    inUseBy: holders.map(({ name }) => name),
  });
};

const removeVolumeGeneration = (
  provider: Pick<RuntimeProviderShape, "id" | "removeVolume">,
  volume: { readonly ref: VolumeRef; readonly identity: VolumeIdentity },
  options?: { readonly settle?: boolean },
) =>
  provider
    .removeVolume(volume.ref, volume.identity.generation)
    .pipe(
      Effect.tap((outcome) =>
        options?.settle === false || (outcome.outcome !== "removed" && outcome.outcome !== "absent")
          ? Effect.void
          : settleGoneVolume(volume.identity),
      ),
    );

/** Lock, then remove each volume in order. For callers with no coordination of their own. */
export const removeExactVolumes = Effect.fnUntraced(function* <
  T extends { readonly ref: VolumeRef; readonly identity: VolumeIdentity },
>(
  provider: Pick<RuntimeProviderShape, "id" | "removeVolume">,
  operation: string,
  volumes: ReadonlyArray<T>,
  each: (volume: T, outcome: VolumeRemovalOutcome) => Effect.Effect<void, ProviderError>,
) {
  const state = yield* Effect.serviceOption(StateStore);
  if (Option.isNone(state))
    return yield* Effect.fail(
      new ProviderUnavailableError({
        providerId: provider.id,
        operation,
        message: "Volume removal requires the physical volume lock service.",
        remediation: "Retry with the normal Lando runtime bootstrap.",
      }),
    );
  yield* withPhysicalVolumeLocks(
    state.value,
    volumes.map(({ identity }) => ({
      key: identity.coordinationKey,
      name: identity.nativeName,
      mode: "exclusive" as const,
      resource: `volume ${identity.nativeName}`,
    })),
    Effect.forEach(
      volumes,
      (volume) =>
        removeVolumeGeneration(provider, volume).pipe(Effect.flatMap((outcome) => each(volume, outcome))),
      { discard: true },
    ),
  );
});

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
  /** The provider answered and nothing was deleted; withdraw the recorded attempt. */
  readonly onNotDeleted?: (ref: VolumeRef, why: "in-use" | "absent" | "changed") => Effect.Effect<void>;
  readonly recordRemoval: (ref: VolumeRef) => Effect.Effect<void>;
  readonly body: Effect.Effect<A, E, R>;
}): Effect.fn.Return<A, E | ProviderError, R> {
  const { provider } = input;
  const active = yield* activeLocatedVolumes;
  const held = yield* heldVolumeLocks;
  const proven: Array<{
    readonly ref: VolumeRef;
    readonly generation: string;
    readonly binding: (typeof active)[number];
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
  const observeHeld = Effect.fnUntraced(function* (binding: (typeof active)[number]) {
    const locator = yield* provider.locateVolume(binding.ref);
    if (!sameVolumeLocation(binding.locator, locator))
      return yield* removalFailure(
        provider.id,
        binding.ref,
        "changed its native name or physical coordination key.",
      );
    return locator;
  });
  const proveGeneration = Effect.fnUntraced(function* (binding: (typeof active)[number], generation: string) {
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
        yield* settleGoneVolume(identity);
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
      yield* settleGoneVolume(volume.identity);
      bindings = rebindVolume(bindings, volume.binding, volume.ref, observed.absent);
      continue;
    }
    const outcome = yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        yield* input.onAttempt?.(volume.ref) ?? Effect.void;
        const exit = yield* Effect.exit(
          restore(
            removeVolumeGeneration(
              provider,
              { ref: volume.ref, identity: observed.identity },
              { settle: false },
            ),
          ),
        );
        if (Exit.isFailure(exit)) return yield* Effect.failCause(exit.cause);
        switch (exit.value.outcome) {
          case "removed":
            yield* input.recordRemoval(volume.ref);
            return exit.value.outcome;
          case "absent":
            yield* input.onNotDeleted?.(volume.ref, "absent") ?? Effect.void;
            return exit.value.outcome;
          case "in-use":
            yield* input.onNotDeleted?.(volume.ref, "in-use") ?? Effect.void;
            return yield* Effect.fail(volumeInUseFailure(provider.id, volume.ref, exit.value.holders));
          case "changed":
            yield* input.onNotDeleted?.(volume.ref, "changed") ?? Effect.void;
            return yield* Effect.fail(
              removalFailure(provider.id, volume.ref, "changed since it was proven."),
            );
          default:
            return exit.value satisfies never;
        }
      }),
    );
    if (outcome === "removed" || outcome === "absent") yield* settleGoneVolume(observed.identity);
    if (outcome === "absent") {
      bindings = rebindVolume(bindings, volume.binding, volume.ref, {
        coordinationKey: volume.binding.locator.coordinationKey,
        nativeName: volume.binding.locator.nativeName,
        presence: "absent",
      });
      continue;
    }
    const after = yield* observeHeld(volume.binding);
    if (after.presence !== "absent")
      return yield* removalFailure(
        provider.id,
        volume.ref,
        "is still present after its delete returned.",
        "Inspect the volume; another process may have recreated it.",
      );
    bindings = rebindVolume(bindings, volume.binding, volume.ref, after);
  }
  for (const { locator } of bindings)
    if (locator.presence === "absent") yield* forgetCreatedVolume(locator.coordinationKey);
  return yield* input.body.pipe(Effect.provideService(ActiveLocatedVolumes, bindings));
});
