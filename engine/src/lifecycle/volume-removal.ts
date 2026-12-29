import { volumeInUseMessage, volumeInUseRemediation } from "@lando/container-runtime/ephemeral-data-helpers";
import { volumeRemovalEngine } from "@lando/container-runtime/volume-removal-engine";
import { ProviderUnavailableError, VolumeOperationError } from "@lando/sdk/errors";
import type { AbsolutePath, VolumeIdentity, VolumeRef, VolumeRemovalOutcome } from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import { type ProviderError, type RuntimeProviderShape, StateStore } from "@lando/sdk/services";
import { heldVolumeLocks, holdsVolumeLock, withPhysicalVolumeLocks } from "@lando/state-store/volume-lock";
import { Effect, Exit, Option } from "effect";
import { forgetCreatedVolume } from "./created-volumes.ts";
import { ActiveLocatedVolumes, activeLocatedVolumes, rebindVolume } from "./volume-coordination.ts";
import { sameVolumeLocation } from "./volume-location.ts";
import { settleAbsentVolume, settleGoneVolume } from "./volume-receipts.ts";

export { settleAbsentVolume, settleGoneVolume, volumeReceiptsLayer } from "./volume-receipts.ts";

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
  const removed: string[] = [];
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
      Effect.fnUntraced(function* (volume) {
        const { identity, ref } = volume;
        const engine = yield* volumeRemovalEngine(provider.id, identity);
        const outcome = yield* provider.removeVolume(ref, identity.generation).pipe(engine.observe);
        yield* each(volume, outcome);
        if (outcome.outcome === "removed") removed.push(identity.nativeName);
        if (outcome.outcome === "removed" || outcome.outcome === "absent")
          yield* engine.settle(outcome.outcome, settleGoneVolume(identity), removed);
      }),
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
  readonly absent?: ReadonlyArray<{ readonly ref: VolumeRef; readonly ownerRoot: AbsolutePath }>;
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
    const { coordinationKey: key, nativeName: name } = binding.locator;
    if (!holdsVolumeLock(held, { key, name, mode: "exclusive" }))
      return yield* removalFailure(
        provider.id,
        target,
        "must be held exclusively before deletion or rebinding.",
        "Run the deletion inside the lifecycle volume coordination that holds the physical-volume lock.",
      );
    return binding;
  });
  const observeHeld = Effect.fnUntraced(function* (
    binding: (typeof active)[number],
    guard?: Effect.Success<ReturnType<typeof volumeRemovalEngine>>,
  ) {
    const engine = guard ?? (yield* volumeRemovalEngine(provider.id, binding.locator));
    const locator = yield* provider.locateVolume(binding.ref).pipe(engine.observe);
    if (!sameVolumeLocation(binding.locator, locator))
      return yield* removalFailure(
        provider.id,
        binding.ref,
        "changed its native name or physical coordination key.",
      );
    return { locator, engine };
  });
  const proveGeneration = Effect.fnUntraced(function* (binding: (typeof active)[number], generation: string) {
    const { locator: current, engine } = yield* observeHeld(binding);
    if (current.presence === "absent")
      return { absent: { locator: current, settle: engine.settle } } as const;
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
      yield* observed.absent.settle(
        "absent",
        identity?.generation === volume.generation ? settleGoneVolume(identity) : Effect.void,
      );
      bindings = rebindVolume(bindings, binding, volume.ref, observed.absent.locator);
    } else proven.push({ ...volume, binding, identity: observed.identity });
  }

  // A store that was present at admission and is gone now keeps a present binding, and apply
  // would refuse it after services stopped. Re-observe it absent and rebind under the same hold.
  for (const { ref, ownerRoot } of input.absent ?? []) {
    const binding = yield* heldBinding(ref);
    const { locator: observed, engine } = yield* observeHeld(binding);
    if (observed.presence !== "absent")
      return yield* removalFailure(
        provider.id,
        ref,
        "is no longer absent as it was proven; nothing was deleted.",
      );
    yield* engine.settle("absent", settleAbsentVolume({ ...observed, ownerRoot }));
    bindings = rebindVolume(bindings, binding, ref, observed);
  }
  for (const volume of proven) {
    // Narration may block on observers, so it runs before the uninterruptible section. Only the
    // attempt record, the delete dispatch, and ledger update are protected:
    // an attempt the provider committed but never answered is reported as possibly deleted.
    yield* input.beforeRemove(volume.ref);
    const observed = yield* proveGeneration(volume.binding, volume.generation);
    if ("absent" in observed) {
      yield* observed.absent.settle("absent", settleGoneVolume(volume.identity));
      bindings = rebindVolume(bindings, volume.binding, volume.ref, observed.absent.locator);
      continue;
    }
    const engine = yield* volumeRemovalEngine(provider.id, observed.identity);
    const outcome = yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        yield* input.onAttempt?.(volume.ref) ?? Effect.void;
        const exit = yield* Effect.exit(
          restore(provider.removeVolume(volume.ref, observed.identity.generation).pipe(engine.observe)),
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
    if (outcome === "absent") {
      yield* engine.settle(outcome, settleGoneVolume(observed.identity));
      bindings = rebindVolume(bindings, volume.binding, volume.ref, {
        coordinationKey: volume.binding.locator.coordinationKey,
        nativeName: volume.binding.locator.nativeName,
        presence: "absent",
      });
      continue;
    }
    const { locator: after } = yield* observeHeld(volume.binding, engine);
    if (after.presence !== "absent")
      return yield* removalFailure(
        provider.id,
        volume.ref,
        "is still present after its delete returned.",
        "Inspect the volume; another process may have recreated it.",
      );
    yield* engine.settle(outcome, settleGoneVolume(observed.identity));
    bindings = rebindVolume(bindings, volume.binding, volume.ref, after);
  }
  for (const { locator } of bindings)
    if (locator.presence === "absent") yield* forgetCreatedVolume(locator.coordinationKey);
  return yield* input.body.pipe(Effect.provideService(ActiveLocatedVolumes, bindings));
});
