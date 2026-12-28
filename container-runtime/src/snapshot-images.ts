import type { VolumeSnapshotRef } from "@lando/sdk/schema";
import { Effect } from "effect";
import type { PodmanApiClient } from "./engine-api.ts";
import { podmanEngineIdentity } from "./engine-identity.ts";
import {
  type SnapshotEngine,
  deleteSnapshotImage,
  inspectSnapshotImage,
  requestImageId,
  verificationFailure,
} from "./snapshot-image-store.ts";

export { captureSnapshotImage } from "./snapshot-capture.ts";
export { listNativeSnapshots } from "./snapshot-image-store.ts";

export const restoreSnapshotImage = Effect.fnUntraced(function* (
  engine: SnapshotEngine,
  snapshot: VolumeSnapshotRef,
) {
  const digest = yield* inspectSnapshotImage(engine, snapshot, "restoreVolume");
  if (!digest)
    return yield* Effect.fail(
      verificationFailure(
        engine,
        "restoreVolume",
        "The saved snapshot image is missing from the local engine.",
      ),
    );
  return requestImageId(digest);
});

export const removeSnapshotImage = Effect.fnUntraced(function* (
  engine: SnapshotEngine,
  snapshot: VolumeSnapshotRef,
) {
  const digest = yield* inspectSnapshotImage(engine, snapshot, "removeVolumeSnapshot");
  if (digest) yield* deleteSnapshotImage(engine, { id: snapshot.id, digest }, "removeVolumeSnapshot");
});

export const inspectPodmanSnapshot = Effect.fn("RuntimeProvider.inspectVolumeSnapshot")(function* (
  connection: { readonly api: PodmanApiClient; readonly endpoint: string; readonly providerId: string },
  snapshot: VolumeSnapshotRef,
) {
  const { api, endpoint } = connection;
  const failure = (reason?: string) => verificationFailure(connection, "inspectVolumeSnapshot", reason);
  if (snapshot.provider !== connection.providerId) return yield* Effect.fail(failure());
  const engine = podmanEngineIdentity(yield* api.info, endpoint);
  if (!engine) return yield* Effect.fail(failure("The snapshot engine could not be identified."));
  const digest = yield* inspectSnapshotImage(connection, snapshot, "inspectVolumeSnapshot");
  if (podmanEngineIdentity(yield* api.info, endpoint)?.fingerprint !== engine.fingerprint)
    return yield* Effect.fail(failure("The snapshot engine changed during inspection."));
  return { engine, status: digest === undefined ? ("absent" as const) : ("present" as const) };
});
