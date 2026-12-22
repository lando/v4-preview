import { lstat, readdir, realpath, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { LandoPaths } from "@lando/paths";
import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { DataTransferError, StateStoreError, errnoCode } from "@lando/sdk/errors";
import type { StateStoreShape } from "@lando/sdk/services";
import { Effect } from "effect";
import {
  containedSnapshotPath,
  isSqliteSnapshotStore,
  requireOwnerKey,
  stateFailure,
} from "./snapshot-paths.ts";

interface CaptureStore {
  readonly ownerKey: string;
  readonly store: string;
}

interface CapturePersistence {
  readonly paths: Pick<LandoPaths, "snapshotsDir">;
  readonly stateStore: Pick<StateStoreShape, "withLock">;
}

/** An archive capture, or the temporary file it is published from, named by its snapshot id. */
const captureArchivePattern =
  /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.tar(?:\.gz|\.zst)?(?:\.tmp-[0-9a-f-]{36})?$/u;

/**
 * Proof that one store's capture lock is held. The class is not exported and its protected member
 * rejects lookalikes and copies, so only `withSnapshotCaptureLock` can produce one.
 */
class CaptureLock implements CaptureStore {
  declare protected readonly held: true;
  constructor(
    readonly ownerKey: string,
    readonly store: string,
  ) {}
}
export type SnapshotCaptureLock = CaptureLock;

/**
 * Exclude every other capture and leftover cleanup of one owner's store, on any provider. Hold it
 * from before the first payload byte until the sidecar is committed or the rollback has finished:
 * until then the archive has no sidecar and is indistinguishable from an abandoned one.
 *
 * This is a leaf lock. Take it after any app or physical-volume lock, and acquire neither those nor
 * another capture lock inside it.
 */
export const withSnapshotCaptureLock = <A, E, R>(
  stateStore: CapturePersistence["stateStore"],
  target: CaptureStore,
  body: (lock: SnapshotCaptureLock) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | StateStoreError, R> =>
  stateStore.withLock(
    sha256Hex(JSON.stringify(["snapshot-capture", target.ownerKey, target.store])),
    Effect.suspend(() => body(new CaptureLock(target.ownerKey, target.store))),
    {
      wait: "operation",
      resource: `snapshots of ${target.store}`.slice(0, 512),
    },
  );

/** Keep the lock's own explanation: it names the holder or says how to repair the lock. */
export const captureLockFailure = <E>(cause: E | StateStoreError) =>
  cause instanceof StateStoreError
    ? new DataTransferError({
        message: "Lando could not get exclusive access to this database's snapshots.",
        operation: "capture-lock",
        remediation: cause.remediation,
        cause,
      })
    : cause;

const isAbsent = async (path: string): Promise<boolean> => {
  try {
    await lstat(path);
    return false;
  } catch (cause) {
    if (errnoCode(cause) === "ENOENT") return true;
    throw cause;
  }
};

const entriesOf = async (directory: string) => {
  try {
    // A linked directory can lead to captures this owner's lock does not cover.
    return (await realpath(directory)) === directory ? await readdir(directory, { withFileTypes: true }) : [];
  } catch (cause) {
    if (errnoCode(cause) === "ENOENT") return [];
    throw cause;
  }
};

/**
 * Archives without any sidecar. A sidecar that is present but unreadable, corrupt, or newer still
 * claims its archive, so only its absence counts.
 */
const abandonedCaptures = async (directory: string): Promise<ReadonlyArray<string>> => {
  const abandoned: string[] = [];
  for (const entry of await entriesOf(directory)) {
    const id = entry.isFile() ? captureArchivePattern.exec(entry.name)?.[1] : undefined;
    if (id !== undefined && (await isAbsent(join(directory, `${id}.json`))))
      abandoned.push(join(directory, entry.name));
  }
  return abandoned;
};

/** Whether this call deleted the file; another process may have removed it first. */
const removeFile = (path: string): Promise<boolean> =>
  unlink(path).then(
    () => true,
    (cause: unknown) => {
      if (errnoCode(cause) === "ENOENT") return false;
      throw cause;
    },
  );

const leftoverFailure = (cause: unknown) =>
  cause instanceof DataTransferError ? cause : stateFailure("remove-leftovers", cause);

const storeDirectory = (persistence: Pick<CapturePersistence, "paths">, target: CaptureStore) =>
  requireOwnerKey(target.ownerKey).pipe(
    Effect.andThen(containedSnapshotPath(persistence.paths, [target.ownerKey, target.store])),
  );

const removeAbandonedCaptures = Effect.fnUntraced(function* (
  persistence: Pick<CapturePersistence, "paths">,
  lock: SnapshotCaptureLock,
) {
  const directory = yield* storeDirectory(persistence, lock);
  // A promise outlives an interrupt. Left running after the lock is released, this scan could find
  // the next capture's archive before its sidecar exists and delete it.
  return yield* Effect.tryPromise({
    try: async () => {
      // One file that cannot be deleted must not keep the others on disk.
      const removals = await Promise.allSettled((await abandonedCaptures(directory)).map(removeFile));
      let removed = false;
      for (const removal of removals) {
        if (removal.status === "rejected") throw removal.reason;
        removed ||= removal.value;
      }
      return removed;
    },
    catch: leftoverFailure,
  }).pipe(Effect.uninterruptible);
});

/**
 * Reclaim what killed volume captures left in the locked store. SQLite stores are skipped: an
 * uncataloged archive there is a recovery file its user was told to keep.
 */
export const reclaimAbandonedCaptures = Effect.fn("DataMover.reclaimAbandonedCaptures")(function* (
  persistence: Pick<CapturePersistence, "paths">,
  lock: SnapshotCaptureLock,
) {
  if (isSqliteSnapshotStore(lock.store)) return;
  yield* removeAbandonedCaptures(persistence, lock).pipe(
    Effect.catch((cause) => Effect.logWarning("Could not remove leftover snapshot copies.", cause)),
  );
});

const storesWithLeftovers = Effect.fnUntraced(function* (
  persistence: Pick<CapturePersistence, "paths">,
  ownerKey: string,
) {
  yield* requireOwnerKey(ownerKey);
  const owner = yield* containedSnapshotPath(persistence.paths, [ownerKey]);
  return yield* Effect.tryPromise({
    try: async () => {
      const stores: string[] = [];
      for (const entry of await entriesOf(owner))
        if (entry.isDirectory() && (await abandonedCaptures(join(owner, entry.name))).length > 0)
          stores.push(entry.name);
      return stores;
    },
    catch: leftoverFailure,
  });
});

/** Whether an owner has uncataloged archives. An active capture counts until it commits. */
export const hasSnapshotLeftovers = Effect.fn("DataMover.hasSnapshotLeftovers")(function* (
  persistence: Pick<CapturePersistence, "paths">,
  ownerKey: string,
) {
  return (yield* storesWithLeftovers(persistence, ownerKey)).length > 0;
});

/**
 * Delete every uncataloged archive an owner has, SQLite recovery files included, and report whether
 * this call deleted any.
 */
export const removeSnapshotLeftovers = Effect.fn("DataMover.removeSnapshotLeftovers")(function* (
  persistence: CapturePersistence,
  ownerKey: string,
) {
  let removed = false;
  for (const store of yield* storesWithLeftovers(persistence, ownerKey)) {
    const deleted = yield* withSnapshotCaptureLock(persistence.stateStore, { ownerKey, store }, (lock) =>
      removeAbandonedCaptures(persistence, lock),
    ).pipe(mapFailures(captureLockFailure));
    removed ||= deleted;
  }
  return removed;
});
