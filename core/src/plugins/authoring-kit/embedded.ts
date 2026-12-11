import { gunzipSync } from "node:zlib";

import { KIT_ARCHIVE_PATTERN, KIT_DESCRIPTOR_PATTERN } from "./catalog.ts";
import { decodeKitDescriptor } from "./descriptor.ts";
import type { AuthoringKitPlan } from "./plan.ts";

export type EmbeddedKitFile = Blob & { readonly name: string };

/** Embedded assets keep their base file name; the digest in that name is the identity. */
export const embeddedKitFiles = (): readonly EmbeddedKitFile[] =>
  Bun.embeddedFiles.flatMap((file) =>
    "name" in file && typeof file.name === "string" ? [Object.assign(file, { name: file.name })] : [],
  );

const onlyMatch = (
  files: readonly EmbeddedKitFile[],
  pattern: RegExp,
  description: string,
): { readonly digest: string; readonly file: EmbeddedKitFile } => {
  const matches = files.flatMap((file) => {
    const digest = pattern.exec(file.name)?.[1];
    return digest === undefined ? [] : [{ digest, file }];
  });
  const [match] = matches;
  if (matches.length !== 1 || match === undefined)
    throw new Error(`Expected exactly one embedded ${description}, found ${matches.length}.`);
  return match;
};

/**
 * Read the kit a compiled binary carries. Only the small descriptor is decompressed on a
 * warm project; the archive stays untouched until something actually needs installing.
 */
export const loadEmbeddedAuthoringKit = async (
  files: readonly EmbeddedKitFile[] = embeddedKitFiles(),
): Promise<AuthoringKitPlan> => {
  const descriptorEntry = onlyMatch(files, KIT_DESCRIPTOR_PATTERN, "plugin authoring kit descriptor");
  const descriptor = decodeKitDescriptor(
    new TextDecoder().decode(gunzipSync(new Uint8Array(await descriptorEntry.file.arrayBuffer()))),
  );
  if (descriptor.digest !== descriptorEntry.digest)
    throw new Error("The embedded plugin authoring kit descriptor does not match its file name.");
  const archive = onlyMatch(files, KIT_ARCHIVE_PATTERN, "plugin authoring kit archive");
  if (archive.digest !== descriptor.digest)
    throw new Error("The embedded plugin authoring kit archive does not belong to its descriptor.");
  return {
    descriptor,
    payload: async () => ({
      kind: "archive",
      bytes: new Uint8Array(await archive.file.arrayBuffer()),
    }),
  };
};
