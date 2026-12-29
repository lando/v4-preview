import type { VolumeSnapshotInspection, VolumeSnapshotRef } from "@lando/sdk/schema";
import type { ProviderError } from "@lando/sdk/services";
import { Effect } from "effect";
import type { PodmanApiClient } from "./engine-api.ts";
import {
  CurrentSnapshotObservation,
  type SnapshotEngine,
  bindSnapshotEngine,
  confirmPublicationEngine,
  confirmSnapshotEngine,
  importingPublication,
  verificationFailure,
} from "./snapshot-engine.ts";
import { deleteSnapshotImage, inspectSnapshotImage, requestImageId } from "./snapshot-image-store.ts";

export { guardPublicationVolume } from "./publication-volume.ts";
export { captureSnapshotImage } from "./snapshot-capture.ts";
export {
  currentPublicationSuccessor,
  importingPublication,
  publicationSuccessor,
  snapshotObservation,
  snapshotRestoreEngine,
  withPublicationEngine,
} from "./snapshot-engine.ts";
export { listNativeSnapshots } from "./snapshot-image-store.ts";

export const snapshotObservationGuard = Effect.fnUntraced(function* (connection: SnapshotEngine) {
  const observation = yield* CurrentSnapshotObservation;
  if (!observation) return;
  const { source } = observation;
  if (source === "capture") {
    const engine = yield* bindSnapshotEngine(connection, "snapshotVolume", observation.identity);
    observation.identity = engine.identity;
    return confirmSnapshotEngine(engine, "snapshotVolume");
  }
  // Only a witness needs a helper before provider restore verifies the image.
  return Effect.gen(function* () {
    const identity = source.engine ?? observation.identity;
    if (identity) return yield* confirmSnapshotEngine({ ...connection, identity }, "restoreVolume");
    yield* restoreSnapshotImage(connection, source);
  });
});

export const restoreSnapshotImage = Effect.fnUntraced(function* (
  connection: SnapshotEngine,
  snapshot: VolumeSnapshotRef,
) {
  const observation = yield* CurrentSnapshotObservation;
  const { engine, digest } = yield* inspectSnapshotImage(
    connection,
    observation?.identity && !snapshot.engine ? { ...snapshot, engine: observation.identity } : snapshot,
    "restoreVolume",
  );
  if (!digest)
    return yield* Effect.fail(
      verificationFailure(
        engine,
        "restoreVolume",
        "The saved snapshot image is missing from the local engine.",
      ),
    );
  if (observation) observation.identity ??= engine.identity;
  // Inspection has proved both fingerprints match. Keep the publisher's proof so a
  // failed cleanup probe cannot be forgotten when disposal checks the engine again.
  const confirmEngine = (yield* importingPublication)
    ? confirmPublicationEngine
    : confirmSnapshotEngine(engine, "restoreVolume");
  return { image: requestImageId(digest), confirmEngine };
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
