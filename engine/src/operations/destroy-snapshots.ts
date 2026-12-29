import { hasCheckpointsToPurge, purgeCheckpointManifests } from "@lando/data-mover/checkpoints";
import { hasSnapshotLeftovers, removeSnapshotLeftovers } from "@lando/data-mover/snapshot-captures";
import { PreparedSnapshotOwner } from "@lando/data-mover/snapshot-removal";
import {
  type AbsolutePath,
  type AppPlanBase,
  type SnapshotInfo,
  appIdentityKey,
  planAppIdentity,
  snapshotHandle,
} from "@lando/sdk/schema";
import { DataMover, PathsService, StateStore } from "@lando/sdk/services";
import { Effect } from "effect";

export const ownedSnapshots = Effect.fn("AppOperation.ownedSnapshots")(function* (
  roots: ReadonlyArray<AbsolutePath>,
) {
  const mover = yield* DataMover;
  const owned = new Map<string, SnapshotInfo>();
  for (const root of roots) {
    for (const info of yield* mover.listSnapshots({ ownerKey: appIdentityKey("owner", root) })) {
      owned.set(`${info.owner.ownerKey}\0${info.id}`, info);
    }
  }
  return [...owned.values()];
});

export const snapshotRemoval = (info: SnapshotInfo, preparedOwners?: ReadonlySet<string>) => ({
  handle: snapshotHandle(info),
  preparedOwner: info.native && preparedOwners?.has(info.native.provider) ? info.native.provider : undefined,
});

export const removeSnapshots = Effect.fn("AppOperation.removeSnapshots")(function* (
  targets: ReadonlyArray<ReturnType<typeof snapshotRemoval>>,
) {
  const mover = yield* DataMover;
  let removed = 0;
  for (const { handle, preparedOwner } of targets) {
    const outcome = yield* mover.removeSnapshot(handle).pipe(
      Effect.provideService(PreparedSnapshotOwner, preparedOwner),
      Effect.as("removed" as const),
      // Another destroy or prune removed it after listing; it is gone, but not by this purge.
      Effect.catchTag("SnapshotNotFoundError", () => Effect.succeed("absent" as const)),
    );
    if (outcome === "removed") removed += 1;
  }
  return removed;
});

/** The roots that own checkpoints or uncataloged archives, which no other evidence reveals. */
export const snapshotLeftoverRoots = Effect.fn("AppOperation.snapshotLeftoverRoots")(function* (
  roots: ReadonlyArray<AbsolutePath>,
) {
  const paths = yield* PathsService;
  return yield* Effect.filter(roots, (root) =>
    Effect.gen(function* () {
      if (yield* hasCheckpointsToPurge(planAppIdentity({ root }))) return true;
      return yield* hasSnapshotLeftovers({ paths }, appIdentityKey("owner", root));
    }),
  );
});

export const purgeCheckpoints = Effect.fn("AppOperation.purgeCheckpoints")(function* (
  roots: ReadonlyArray<AbsolutePath>,
) {
  const removed = yield* Effect.forEach(roots, (root) => purgeCheckpointManifests(planAppIdentity({ root })));
  return removed.includes(true);
});

/** Delete the uncataloged archives of these roots and report whether this purge deleted any. */
export const purgeSnapshotLeftovers = Effect.fn("AppOperation.purgeSnapshotLeftovers")(function* (
  roots: ReadonlyArray<AbsolutePath>,
) {
  const paths = yield* PathsService;
  const stateStore = yield* StateStore;
  let removed = false;
  for (const root of roots) {
    const deleted = yield* removeSnapshotLeftovers({ paths, stateStore }, appIdentityKey("owner", root));
    removed ||= deleted;
  }
  return removed;
});

export const scratchOwnedSnapshots = Effect.fn("AppOperation.scratchOwnedSnapshots")(function* (
  plan: AppPlanBase,
) {
  const mover = yield* DataMover;
  const snapshots = yield* mover.listSnapshots({ ownerKey: planAppIdentity(plan).ownerKey });
  return snapshots.filter((info) => info.store.app === plan.id).map((info) => snapshotRemoval(info));
});
