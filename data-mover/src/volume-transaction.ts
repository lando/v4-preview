import { mapFailures } from "@lando/sdk/command-result";
import type { DataTransferError, StateStoreError } from "@lando/sdk/errors";
import type { VolumeRef } from "@lando/sdk/schema";
import type { RuntimeProviderShape, StateStoreShape } from "@lando/sdk/services";
import { withPhysicalVolumeLock, withPhysicalVolumeLocks } from "@lando/state-store/volume-lock";
import { Effect, Semaphore } from "effect";
import { providerFailure } from "./provider-failure.ts";
import { withImportEngine } from "./volume-publication.ts";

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

/** Serialize one provider volume transaction for a coordination key. */
const withVolumeTransaction = <A, E, R>(
  coordinationKey: string,
  body: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => gateFor(coordinationKey).withPermits(1)(body);

/** Serialize several keys in sorted order; callers pass every key the transaction touches. */
const withVolumeTransactions = <A, E, R>(
  coordinationKeys: ReadonlyArray<string>,
  body: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => {
  const keys = [...new Set(coordinationKeys)].sort();
  const acquire = (index: number): Effect.Effect<A, E, R> => {
    const key = keys[index];
    return key === undefined ? body : withVolumeTransaction(key, acquire(index + 1));
  };
  return acquire(0);
};

export const volumeLockRequestFor = (
  provider: RuntimeProviderShape,
  ref: VolumeRef,
  options?: Parameters<RuntimeProviderShape["locateVolume"]>[1],
) =>
  provider.locateVolume(ref, options).pipe(
    mapFailures((cause) => providerFailure("locateVolume", cause)),
    Effect.map((locator) => ({ key: locator.coordinationKey, name: locator.nativeName })),
  );

/**
 * Physical-volume lock first, then the transaction gate; every volume path uses this order.
 * A caller that already holds the lock (SQL recovery) re-enters it and then waits only on the
 * gate, while a non-holder waits on the lock without holding a gate, so no wait cycle exists.
 */
export const withVolumeTransactionLock = <A, E, R>(
  stateStore: StateStoreShape,
  request: { readonly key: string; readonly name: string },
  body: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | StateStoreError, R> =>
  withPhysicalVolumeLock(
    stateStore,
    { key: request.key, name: request.name, mode: "exclusive" },
    withVolumeTransaction(request.key, body),
  );

/** Locate without a witness: a previous restore may constrain which engine can run one. */
export const withVolumeTransfer = Effect.fnUntraced(function* <A, E, R>(
  stateStore: StateStoreShape,
  input: {
    readonly provider: RuntimeProviderShape;
    readonly source?: VolumeRef;
    readonly target?: VolumeRef;
  },
  body: Effect.Effect<A, E, R>,
): Effect.fn.Return<A, E | DataTransferError | StateStoreError, R> {
  const { provider, source, target } = input;
  const requests = [];
  if (source) requests.push(yield* volumeLockRequestFor(provider, source, target && { metadataOnly: true }));
  let transaction: Effect.Effect<A, E | DataTransferError, R> = body;
  if (target) {
    const lock = yield* volumeLockRequestFor(provider, target, { metadataOnly: true });
    requests.push(lock);
    transaction = withImportEngine(stateStore, { provider, target, key: lock.key }, body);
  }
  return yield* withPhysicalVolumeLocks(
    stateStore,
    requests.map((request) => ({ key: request.key, name: request.name, mode: "exclusive" as const })),
    withVolumeTransactions(
      requests.map((request) => request.key),
      transaction,
    ),
  );
});
