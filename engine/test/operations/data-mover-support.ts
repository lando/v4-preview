import { type AppPlanBase, type SnapshotInfo, planAppIdentity } from "@lando/sdk/schema";
import { DataMover, type RuntimeProviderShape } from "@lando/sdk/services";
import { DateTime, Effect, Layer, Stream } from "effect";
import { podmanStorage } from "../support/podman-storage.ts";

export const ownedNativeSnapshot = (app: Pick<AppPlanBase, "id" | "root">, present = () => true) => {
  const { identity: engine } = podmanStorage("/run/managed");
  const native = {
    provider: "lando",
    id: "owned",
    digest: "sha256:snapshot",
    sizeBytes: 1,
    format: "native",
    engine,
  } as const;
  const snapshot: SnapshotInfo = {
    id: native.id,
    owner: planAppIdentity(app),
    store: { app: app.id, store: "database" },
    digest: native.digest,
    sizeBytes: native.sizeBytes,
    createdAt: DateTime.makeUnsafe("2026-05-15T00:00:00Z"),
    native,
  };
  const inspectVolumeSnapshot: RuntimeProviderShape["inspectVolumeSnapshot"] = (ref) =>
    Effect.sync(() => ({
      engine,
      status:
        present() && ref.id === native.id && ref.digest === native.digest
          ? ("present" as const)
          : ("absent" as const),
    }));
  return { snapshot, inspectVolumeSnapshot };
};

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
