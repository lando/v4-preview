import type { ProviderUnavailableError } from "@lando/sdk/errors";
import type { VolumeSnapshotRef } from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { Effect } from "effect";

const engine = { endpoint: "/run/destroy.sock", fingerprint: "destroy-engine" };

export const makeDestroySnapshots = (remove: Effect.Effect<void, ProviderUnavailableError> = Effect.void) => {
  const images = new Map<string, VolumeSnapshotRef>();
  const removedSnapshots: string[] = [];
  const operations = {
    inspectVolumeSnapshot: (snapshot) =>
      Effect.sync(() => {
        const image = images.get(snapshot.id);
        if (!image) return { engine, status: "absent" as const };
        if (image.digest !== snapshot.digest || image.sizeBytes !== snapshot.sizeBytes)
          throw new Error("Destroy inspected a different snapshot image");
        return { engine, status: "present" as const };
      }),
    removeVolumeSnapshot: (snapshot) =>
      Effect.gen(function* () {
        if (snapshot.engine?.fingerprint !== engine.fingerprint)
          throw new Error("Destroy did not bind the snapshot to the recording engine");
        yield* remove;
        images.delete(snapshot.id);
        removedSnapshots.push(snapshot.id);
      }),
  } satisfies Pick<RuntimeProviderShape, "inspectVolumeSnapshot" | "removeVolumeSnapshot">;
  return { operations, images, removedSnapshots };
};
