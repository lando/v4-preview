import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { DataTransferError, StateStoreError } from "@lando/sdk/errors";
import { formatLockWaitPhrase } from "@lando/sdk/renderer";
import type { AppIdentity, SnapshotHandle } from "@lando/sdk/schema";
import { StateStore, type StateStoreShape } from "@lando/sdk/services";
import { Context, Effect } from "effect";
import { stateFailure } from "./snapshot-paths.ts";

const catalogResource = "checkpoint snapshots";

const catalogLockFailure = <E>(cause: E | StateStoreError) => {
  if (!(cause instanceof StateStoreError)) return cause;
  if (cause.reason !== "lock" || cause.lockFailure !== "timeout" || cause.resource !== catalogResource)
    return stateFailure("lock", cause);

  // Diagnostics project nested causes too. Keep the lock details, not the holder's command or app labels.
  const { ownerPid, heldMs, timeoutMs, remediation } = cause;
  const target = formatLockWaitPhrase({
    resource: catalogResource,
    subject: "resource",
    holder: ownerPid === undefined || heldMs === undefined ? undefined : { pid: ownerPid, heldMs },
  });
  const message = `${timeoutMs === 0 ? "Did not wait" : "Timed out waiting"} for ${target}.`;
  return new DataTransferError({
    operation: "lock",
    reason: "timeout",
    message,
    remediation,
    cause: new StateStoreError({
      operation: cause.operation,
      path: cause.path,
      reason: cause.reason,
      lockFailure: cause.lockFailure,
      resource: catalogResource,
      ownerPid,
      heldMs,
      timeoutMs,
      message,
      remediation,
    }),
  });
};

// Checkpoint captures expose sidecars before they can pin every member. Only retention needs
// to see one side of that whole operation. Deletion still checks the individual member lock.
const catalogLock =
  (stateStore: StateStoreShape, ownerKey: string, mode: "shared" | "exclusive") =>
  <A, E, R>(body: Effect.Effect<A, E, R>) =>
    stateStore
      .withLock(sha256Hex(JSON.stringify(["checkpoint-catalog", ownerKey])), body, {
        mode,
        wait: "operation",
        resource: catalogResource,
      })
      .pipe(mapFailures(catalogLockFailure));

const capturingOwner = Context.Reference<string | undefined>("@lando/data-mover/CheckpointCapture", {
  defaultValue: () => undefined,
});

/** Publication can follow a coordinated capture or pin existing handles on its own. */
export const withCheckpointCapture =
  (owner: AppIdentity) =>
  <A, E, R>(body: Effect.Effect<A, E, R>) =>
    Effect.flatMap(capturingOwner, (held) =>
      held === owner.ownerKey
        ? body
        : StateStore.use((store) =>
            body.pipe(
              Effect.provideService(capturingOwner, owner.ownerKey),
              catalogLock(store, owner.ownerKey, "exclusive"),
            ),
          ),
    );

export const withRetentionRead = (store: StateStoreShape, ownerKey: string) =>
  catalogLock(store, ownerKey, "shared");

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
