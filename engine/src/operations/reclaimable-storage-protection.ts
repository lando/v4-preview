import { legacySnapshotReferences } from "@lando/data-mover/orphaned-snapshots";
import { DataTransferError } from "@lando/sdk/errors";
import type { ReclaimableStorageItem } from "@lando/sdk/schema";
import { DataMover, PathsService, StateStore } from "@lando/sdk/services";
import { Effect, Option } from "effect";
import {
  builtArtifactImageProtections,
  openArtifactBuildResults,
} from "../services/build-artifact-results.ts";

export interface ReclaimableImageProtections {
  readonly liveBuildClaim: boolean;
  readonly imageIds: ReadonlySet<string>;
}

const bareImageId = (id: string): string => id.replace(/^sha256:/u, "");

/**
 * Every image id protected from private runtime reclamation by the shared build index,
 * saved snapshots, or legacy snapshot catalogs. Unreadable evidence fails the read closed.
 */
export const readReclaimableImageProtections = Effect.fnUntraced(function* () {
  const store = yield* StateStore;
  const paths = yield* PathsService;
  const mover = yield* Effect.serviceOption(DataMover);
  if (Option.isNone(mover)) {
    return yield* Effect.fail(
      new DataTransferError({
        operation: "reclaimable-storage-protection",
        message:
          "Private runtime storage protection requires snapshot catalog evidence, but DataMover is unavailable.",
        remediation:
          "Retry with the full provider bootstrap that supplies DataMover; no untagged image was trusted.",
      }),
    );
  }
  const bucket = yield* openArtifactBuildResults(store, "strict");
  const index = yield* bucket.get;
  const protections = builtArtifactImageProtections(index);
  const imageIds = new Set<string>(protections.namedIds);
  const snapshots = yield* mover.value.listSnapshots({});
  for (const info of snapshots) {
    if (info.native === undefined) continue;
    imageIds.add(bareImageId(info.native.id));
    imageIds.add(bareImageId(info.native.digest));
  }
  for (const reference of yield* legacySnapshotReferences(paths)) {
    imageIds.add(bareImageId(reference.id));
  }
  return {
    liveBuildClaim: protections.claims.length > 0,
    imageIds,
  } satisfies ReclaimableImageProtections;
});

/** Protected image ids plus the untagged ancestor chain each protected image needs to run. */
export const protectedReclaimableImageIds = (
  items: ReadonlyArray<ReclaimableStorageItem>,
  protections: ReclaimableImageProtections,
): ReadonlySet<string> => {
  const images = items.filter((item) => item.kind === "untagged-image");
  const protectedIds = new Set<string>();
  for (const image of images) {
    if (protections.liveBuildClaim || protections.imageIds.has(image.id)) protectedIds.add(image.id);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const image of images) {
      if (image.parent === undefined || !protectedIds.has(image.id) || protectedIds.has(image.parent))
        continue;
      protectedIds.add(image.parent);
      changed = true;
    }
  }
  return protectedIds;
};
