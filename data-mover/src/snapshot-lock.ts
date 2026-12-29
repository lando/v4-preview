import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { StateStoreError } from "@lando/sdk/errors";
import type { SnapshotHandle } from "@lando/sdk/schema";
import type { StateStoreShape } from "@lando/sdk/services";
import type { Effect } from "effect";
import { stateFailure } from "./snapshot-paths.ts";

const lockKey = ({ ownerKey, id }: SnapshotHandle): string =>
  sha256Hex(JSON.stringify(["snapshot", ownerKey, id]));

const lockProof = Symbol("snapshot-lock");
export type SnapshotLocks = {
  readonly [lockProof]: true;
  readonly holds: (handle: SnapshotHandle) => boolean;
};

export const withSnapshotLocks = <A, E, R>(
  stateStore: StateStoreShape,
  handles: readonly SnapshotHandle[],
  body: (locks: SnapshotLocks) => Effect.Effect<A, E, R>,
) => {
  const keys = new Set(handles.map(lockKey));
  return [...keys]
    .sort()
    .reduceRight<Effect.Effect<A, E | StateStoreError, R>>(
      (work, key) => stateStore.withLock(key, work),
      body({ [lockProof]: true, holds: (handle) => keys.has(lockKey(handle)) }),
    )
    .pipe(mapFailures((cause) => (cause instanceof StateStoreError ? stateFailure("lock", cause) : cause)));
};
