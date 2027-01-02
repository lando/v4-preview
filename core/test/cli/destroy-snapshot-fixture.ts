import { ok } from "node:assert/strict";
import {
  PODMAN_STORAGE_IDENTITY_VOLUME,
  makePodmanStorageIdentity,
} from "@lando/container-runtime/podman/storage-identity";
import type { ProviderUnavailableError } from "@lando/sdk/errors";
import { type EngineIdentity, ProviderId, type VolumeSnapshotRef } from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { Effect } from "effect";

export const podmanMarkerPath = `/volumes/${PODMAN_STORAGE_IDENTITY_VOLUME}`;
export const podmanMarker = {
  Name: PODMAN_STORAGE_IDENTITY_VOLUME,
  Driver: "local",
  Labels: {
    "dev.lando.storage-identity-version": "1",
    "dev.lando.storage-identity": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  },
} as const;

export const podmanFixtureIdentity = (endpoint: string): EngineIdentity => {
  const identity = Effect.runSync(
    makePodmanStorageIdentity(
      { request: () => Effect.succeed({ status: 200, body: JSON.stringify(podmanMarker) }) },
      endpoint,
      { providerId: "lando" },
    ).read(),
  );
  ok(identity);
  return identity;
};

export const podmanSnapshotEngine = podmanFixtureIdentity("/run/destroy.sock");
export const legacySnapshotProviderId = ProviderId.make("test-snapshot-provider");
export const legacySnapshotEngine = { endpoint: "/run/legacy-snapshots.sock", fingerprint: "destroy-engine" };

export const makeDestroySnapshots = (remove: Effect.Effect<void, ProviderUnavailableError> = Effect.void) => {
  const images = new Map<string, VolumeSnapshotRef>();
  const removedSnapshots: string[] = [];
  const operationsFor = (
    engine: EngineIdentity,
  ): Pick<RuntimeProviderShape, "inspectVolumeSnapshot" | "removeVolumeSnapshot"> => ({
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
  });
  return {
    operations: operationsFor(podmanSnapshotEngine),
    legacyOperations: operationsFor(legacySnapshotEngine),
    images,
    removedSnapshots,
  };
};
