import { mapFailures } from "@lando/sdk/command-result";
import type { DataTransferError, StateStoreError } from "@lando/sdk/errors";
import type { VolumeRef } from "@lando/sdk/schema";
import type { RuntimeProviderShape, StateStoreShape } from "@lando/sdk/services";
import { withPhysicalVolumeLocks } from "@lando/state-store/volume-lock";
import { Effect, Semaphore } from "effect";
import { providerFailure } from "./provider-failure.ts";
import { type TransferVolume, withTransferEngine } from "./volume-publication.ts";

/**
 * One in-process transaction gate per coordination key. The StateStore lock is
 * reentrant for a fiber that already holds the key, so two child fibers under one
 * holder would otherwise run volume transactions concurrently. This gate is not
 * reentrant: DataMover takes it around each whole provider volume transaction and
 * never nests one key inside itself, so a second fiber waits instead of joining.
 */
const gates = new Map<string, Semaphore.Semaphore>();

const gateFor = (coordinationKey: string): Semaphore.Semaphore => {
  const existing = gates.get(coordinationKey);
  if (existing !== undefined) return existing;
  const created = Semaphore.makeUnsafe(1);
  gates.set(coordinationKey, created);
  return created;
};

/** Serialize several keys in sorted order; callers pass every key the transaction touches. */
const withVolumeTransactions = <A, E, R>(
  coordinationKeys: ReadonlyArray<string>,
  body: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => {
  const keys = [...coordinationKeys].sort();
  const acquire = (index: number): Effect.Effect<A, E, R> => {
    const key = keys[index];
    return key === undefined ? body : gateFor(key).withPermits(1)(acquire(index + 1));
  };
  return acquire(0);
};

// A witness is itself a helper. Only ask for the lock address before verifying the recording engine.
const volumeLockRequestFor = (provider: RuntimeProviderShape, ref: VolumeRef, role: TransferVolume["role"]) =>
  provider.locateVolume(ref, { metadataOnly: true }).pipe(
    mapFailures((cause) => providerFailure("locateVolume", cause)),
    Effect.map(({ coordinationKey: key, nativeName: name, presence }) => ({
      ref,
      key,
      name,
      presence,
      role,
    })),
  );

/**
 * Physical-volume lock first, then the transaction gate; every volume path uses this order.
 * A caller that already holds the lock (SQL recovery) re-enters it and then waits only on the
 * gate, while a non-holder waits on the lock without holding a gate, so no wait cycle exists.
 */
export const withVolumeTransfer = Effect.fnUntraced(function* <A, E, R>(
  stateStore: StateStoreShape,
  input: {
    readonly provider: RuntimeProviderShape;
    readonly source?: VolumeRef;
    readonly target?: VolumeRef;
  },
  body: (targetLock: TransferVolume | undefined) => Effect.Effect<A, E, R>,
): Effect.fn.Return<A, E | DataTransferError | StateStoreError, R> {
  const { provider, source, target } = input;
  const from = source && (yield* volumeLockRequestFor(provider, source, "source"));
  const to = target && (yield* volumeLockRequestFor(provider, target, "target"));
  // A transfer onto itself has one gate and one record, which the target supersedes.
  const requests: TransferVolume[] = [];
  if (from && from.key !== to?.key) requests.push(from);
  if (to) requests.push(to);
  return yield* withPhysicalVolumeLocks(
    stateStore,
    requests,
    withVolumeTransactions(
      requests.map((request) => request.key),
      withTransferEngine(stateStore, provider, requests, body(to)),
    ),
  );
});
