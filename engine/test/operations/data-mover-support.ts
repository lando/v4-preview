import { DataMover } from "@lando/sdk/services";
import { Effect, Layer, Stream } from "effect";

export const emptySnapshots = DataMover.of({
  transfer: () => Effect.die("transfer is not used by teardown"),
  prepareServiceTransfer: () => Effect.die("prepareServiceTransfer is not used by teardown"),
  transferWithProgress: () => Stream.die("transferWithProgress is not used by teardown"),
  read: () => Stream.die("read is not used by teardown"),
  snapshot: () => Effect.die("snapshot is not used by teardown"),
  restore: () => Effect.die("restore is not used by teardown"),
  upgradeVolume: () => Effect.die("upgradeVolume is not used by teardown"),
  listSnapshots: () => Effect.succeed([]),
  resolveSnapshot: () => Effect.die("resolveSnapshot is not used by teardown"),
  removeSnapshot: () => Effect.die("no snapshots to remove"),
  pruneSnapshots: () => Effect.die("pruneSnapshots is not used by teardown"),
  findOrphanedSnapshots: Effect.succeed([]),
  removeOrphanedSnapshot: () => Effect.void,
});
export const emptySnapshotsLayer = Layer.succeed(DataMover, emptySnapshots);
