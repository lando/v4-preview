import { randomUUID } from "node:crypto";
import { PortablePath } from "@lando/sdk/schema";
import type { ProviderError } from "@lando/sdk/services";
import { Effect } from "effect";
import { SeedingVolumes } from "./seed-volume-preparation.ts";
import { VOLUME_ARCHIVE_MOUNT } from "./volume-archive.ts";

const archiveMountTarget = PortablePath.make(VOLUME_ARCHIVE_MOUNT);
/** The volume mounted read-write where every archive helper script `cd`s. */
export const archiveMount = (nativeName: string) => ({
  type: "volume" as const,
  store: nativeName,
  target: archiveMountTarget,
  readOnly: false,
});

export interface ArchiveTarget {
  readonly operation: string;
  readonly confirmEngine: Effect.Effect<void, ProviderError>;
  readonly mount: ReturnType<typeof archiveMount>;
  readonly store: string;
  readonly onCommit: (() => void) | undefined;
}

/** One staged replacement of a volume's contents, keyed by its staging id. */
export const allocateStagedArchive = (target: ArchiveTarget) =>
  Effect.map(SeedingVolumes, (seed) => {
    let published = false;
    return {
      ...target,
      stagingId: randomUUID(),
      seed: seed !== undefined,
      parents: seed?.get(target.store),
      /** Recorded after a verified zero exit, before helper cleanup. */
      markPublished: () => {
        published = true;
        target.onCommit?.();
      },
      isPublished: () => published,
    };
  });

export type StagedArchive = Effect.Success<ReturnType<typeof allocateStagedArchive>>;
