import type { VolumeSnapshotInspection, VolumeSnapshotRef } from "@lando/sdk/schema";
import type { ProviderError } from "@lando/sdk/services";
import { Effect } from "effect";
import type { PodmanApiClient } from "./engine-api.ts";
import { type SnapshotEngine, confirmSnapshotEngine, verificationFailure } from "./snapshot-engine.ts";
import { deleteSnapshotImage, inspectSnapshotImage, requestImageId } from "./snapshot-image-store.ts";

export { captureSnapshotImage } from "./snapshot-capture.ts";
export { listNativeSnapshots } from "./snapshot-image-store.ts";

export const restoreSnapshotImage = Effect.fnUntraced(function* (
  connection: SnapshotEngine,
  snapshot: VolumeSnapshotRef,
) {
  const { engine, digest } = yield* inspectSnapshotImage(connection, snapshot, "restoreVolume");
  if (!digest)
    return yield* Effect.fail(
      verificationFailure(
        engine,
        "restoreVolume",
        "The saved snapshot image is missing from the local engine.",
      ),
    );
  return { image: requestImageId(digest), confirmEngine: confirmSnapshotEngine(engine, "restoreVolume") };
});

export const removeSnapshotImage = Effect.fnUntraced(function* (
  connection: SnapshotEngine,
  snapshot: VolumeSnapshotRef,
) {
  const { engine, digest } = yield* inspectSnapshotImage(connection, snapshot, "removeVolumeSnapshot");
  if (digest) yield* deleteSnapshotImage(engine, { id: snapshot.id, digest }, "removeVolumeSnapshot");
});

export const inspectPodmanSnapshot = Effect.fn("RuntimeProvider.inspectVolumeSnapshot")(function* (
  connection: { readonly api: PodmanApiClient; readonly endpoint: string; readonly providerId: string },
  snapshot: VolumeSnapshotRef,
): Effect.fn.Return<VolumeSnapshotInspection, ProviderError> {
  const { api, endpoint, providerId } = connection;
  const { engine, digest } = yield* inspectSnapshotImage(
    { api, endpointNamespace: endpoint, providerId },
    snapshot,
    "inspectVolumeSnapshot",
  );
  return { engine: engine.identity, status: digest === undefined ? "absent" : "present" };
});
