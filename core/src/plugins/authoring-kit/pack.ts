import { gzipSync } from "node:zlib";

import { KIT_MAX_ARCHIVE_BYTES, kitAssetNames } from "./catalog.ts";
import { encodeKitDescriptor } from "./descriptor.ts";
import type { AuthoringKitPlan } from "./plan.ts";

export interface PackedAuthoringKit {
  readonly descriptorName: string;
  readonly archiveName: string;
  /** Gzipped JSON descriptor; small enough for the warm path to read every time. */
  readonly descriptor: Uint8Array;
  readonly archive: Uint8Array;
}

const readEntry = async (file: {
  readonly source?: string;
  readonly bytes?: Uint8Array;
}): Promise<Uint8Array> => file.bytes ?? new Uint8Array(await Bun.file(file.source ?? "").arrayBuffer());

/**
 * Turn a workspace plan into the embedded assets. The compressed archive is the release
 * budget gate: it may not exceed `KIT_MAX_ARCHIVE_BYTES`, and nothing falls back online.
 */
export const packAuthoringKit = async (plan: AuthoringKitPlan): Promise<PackedAuthoringKit> => {
  const payload = await plan.payload();
  if (payload.kind !== "files")
    throw new Error("Only a workspace kit can be packed; an embedded kit has no file list.");
  const entries: Record<string, Uint8Array> = {};
  for (const file of payload.files) entries[file.path] = await readEntry(file);
  const archive = new Uint8Array(await new Bun.Archive(entries, { compress: "gzip" }).bytes());
  if (archive.byteLength > KIT_MAX_ARCHIVE_BYTES)
    throw new Error(
      `The plugin authoring kit archive is ${(archive.byteLength / 1024 / 1024).toFixed(1)} MiB compressed, over the ${KIT_MAX_ARCHIVE_BYTES / 1024 / 1024} MiB limit.`,
    );
  const names = kitAssetNames(plan.descriptor.digest);
  return {
    descriptorName: names.descriptor,
    archiveName: names.archive,
    descriptor: new Uint8Array(gzipSync(encodeKitDescriptor(plan.descriptor))),
    archive,
  };
};
