import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { LANDOFILE_LAYER_POSITIONS } from "@lando/landofile/layers";
import { mapFailures } from "@lando/sdk/command-result";
import { ConfigTranslateError } from "@lando/sdk/errors";
import { type ConfigTranslateDocument, ConfigTranslateSourceId, PortablePath } from "@lando/sdk/schema";
import { Effect } from "effect";
import { layerForSourcePath } from "./app-config-translate-document-set.ts";
import { mediaTypeForSourcePath, resolveContainedSourcePath } from "./app-config-translate-sources.ts";

export const CONFIG_TRANSLATE_MAX_DOCUMENT_BYTES = 1_048_576;

export const readTranslateDocuments = Effect.fnUntraced(function* (
  appRoot: string,
  files: ReadonlyArray<PortablePath>,
  explicit: ReadonlyArray<PortablePath>,
): Effect.fn.Return<ReadonlyArray<ConfigTranslateDocument>, ConfigTranslateError> {
  const documents: ConfigTranslateDocument[] = [];
  for (const path of files) {
    const contained = resolveContainedSourcePath(appRoot, path);
    const resolved = explicit.includes(path)
      ? yield* contained
      : yield* contained.pipe(
          Effect.match({
            onFailure: () => undefined,
            onSuccess: (value) => value,
          }),
        );
    if (resolved === undefined) continue;
    const bytes = yield* Effect.tryPromise({
      try: () =>
        Bun.file(resolved)
          .slice(0, CONFIG_TRANSLATE_MAX_DOCUMENT_BYTES + 1)
          .bytes(),
      catch: (cause) =>
        new ConfigTranslateError({
          message: `Could not read translation source ${path}.`,
          cause,
          remediation: "Check that the source file exists and is readable.",
        }),
    });
    if (bytes.byteLength > CONFIG_TRANSLATE_MAX_DOCUMENT_BYTES) {
      if (explicit.includes(path))
        return yield* Effect.fail(
          new ConfigTranslateError({
            message: `Translation source ${path} exceeds ${CONFIG_TRANSLATE_MAX_DOCUMENT_BYTES} bytes.`,
            remediation: "Reduce the source file to at most 1 MiB before passing --file.",
          }),
        );
      continue;
    }
    documents.push({
      sourceId: ConfigTranslateSourceId.make(path),
      layerId: layerForSourcePath(path),
      path,
      mediaType: mediaTypeForSourcePath(path),
      contentDigest: `sha256:${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}`,
      bytes,
    });
  }
  return documents;
});

const ROOT_LANDOFILES = [
  ...LANDOFILE_LAYER_POSITIONS.flatMap(({ basename }) => [`${basename}.yml`, `${basename}.ts`]),
  ".lando.recipe.yml",
];

/** Stop when a Landofile of the app was skipped, because nobody can say which version it is for. */
export const rejectUnreadLandofiles = Effect.fnUntraced(function* (
  appRoot: string,
  documents: ReadonlyArray<ConfigTranslateDocument>,
): Effect.fn.Return<void, ConfigTranslateError> {
  for (const file of ROOT_LANDOFILES) {
    if (documents.some(({ path }) => path === file)) continue;
    const entry = yield* Effect.promise(() => lstat(join(appRoot, file)).catch(() => undefined));
    if (entry?.isFile() !== true && entry?.isSymbolicLink() !== true) continue;
    yield* resolveContainedSourcePath(appRoot, PortablePath.make(file)).pipe(
      mapFailures(
        (cause) =>
          new ConfigTranslateError({
            message: `${file} is a link to a file that is outside the app or doesn't exist, so conversion can't read it.`,
            cause,
            remediation: `Replace ${file} with a copy of the file it links to, or remove it, then run the command again.`,
          }),
      ),
    );
    // Conversion never reads a TypeScript Landofile.
    if (file.endsWith(".ts")) continue;
    return yield* new ConfigTranslateError({
      message: `${file} is larger than 1 MiB, so Lando didn't read it.`,
      remediation: `Make ${file} at most 1 MiB, then run the command again.`,
    });
  }
});
