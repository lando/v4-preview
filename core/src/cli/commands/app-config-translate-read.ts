import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { withConsistentRootRead } from "@lando/landofile/service";
import { mapFailures } from "@lando/sdk/command-result";
import { ConfigTranslateError } from "@lando/sdk/errors";
import { type ConfigTranslateDocument, ConfigTranslateSourceId, type PortablePath } from "@lando/sdk/schema";
import type { PrivateFileAccess } from "@lando/state-store/private-file-access";
import { Effect, Result } from "effect";
import { invocationSnapshotBoundary } from "./app-config-migrate-write.ts";
import { layerForSourcePath, orderSourcePaths } from "./app-config-translate-document-set.ts";
import {
  discoverSourceFiles,
  mediaTypeForSourcePath,
  parseSourceFilePath,
  rejectUndiscoveredSources,
  resolveContainedSourcePath,
} from "./app-config-translate-sources.ts";

export const CONFIG_TRANSLATE_MAX_DOCUMENT_BYTES = 1_048_576;

type ComposerPolicy = "default" | "auto" | "lando3";

type ComposerCapture =
  | { readonly _tag: "regular"; readonly document: ConfigTranslateDocument }
  | { readonly _tag: "omit"; readonly document: ConfigTranslateDocument }
  | { readonly _tag: "failed"; readonly error: ConfigTranslateError };

interface TranslateDocumentCapture {
  readonly documents: ReadonlyArray<ConfigTranslateDocument>;
  readonly composer: ComposerCapture | undefined;
}

export const readTranslateDocuments = Effect.fnUntraced(function* (
  appRoot: string,
  files: ReadonlyArray<PortablePath>,
  policy: {
    readonly explicit: ReadonlyArray<PortablePath>;
    readonly composer: ComposerPolicy;
  },
): Effect.fn.Return<TranslateDocumentCapture, ConfigTranslateError> {
  const documents: ConfigTranslateDocument[] = [];
  let composer: ComposerCapture | undefined;
  for (const path of files) {
    const selected = policy.explicit.includes(path);
    const contained = resolveContainedSourcePath(appRoot, path);
    const resolved = selected
      ? yield* contained
      : yield* contained.pipe(Effect.catch(() => Effect.succeed(undefined)));
    if (resolved === undefined) continue;
    const inspectComposer = path === "composer.json" && policy.composer !== "default";
    const stats = inspectComposer
      ? yield* Effect.tryPromise(() => lstat(join(appRoot, path))).pipe(
          Effect.catch(() => Effect.succeed(undefined)),
        )
      : undefined;
    // The managed transaction only accepts regular files with a single link.
    const safeComposer = stats?.isFile() === true && stats.nlink === 1;
    if (inspectComposer && !safeComposer && !selected && policy.composer === "lando3") continue;
    const read = Effect.tryPromise({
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
    let bytes: Uint8Array;
    if (inspectComposer && !selected) {
      const result = yield* Effect.result(read);
      if (Result.isFailure(result)) {
        composer = { _tag: "failed", error: result.failure };
        continue;
      }
      bytes = result.success;
    } else {
      bytes = yield* read;
    }
    if (bytes.byteLength > CONFIG_TRANSLATE_MAX_DOCUMENT_BYTES) {
      if (selected)
        return yield* Effect.fail(
          new ConfigTranslateError({
            message: `Translation source ${path} exceeds ${CONFIG_TRANSLATE_MAX_DOCUMENT_BYTES} bytes.`,
            remediation: "Reduce the source file to at most 1 MiB before passing --file.",
          }),
        );
      continue;
    }
    const document = {
      sourceId: ConfigTranslateSourceId.make(path),
      layerId: layerForSourcePath(path),
      path,
      mediaType: mediaTypeForSourcePath(path),
      contentDigest: `sha256:${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}`,
      bytes,
    };
    documents.push(document);
    if (safeComposer) composer = { _tag: "regular", document };
    else if (inspectComposer && !selected) composer = { _tag: "omit", document };
  }
  return { documents, composer };
});

export const captureTranslateSources = Effect.fnUntraced(function* (
  appRoot: string,
  options: {
    readonly files: readonly string[];
    readonly readOnly: boolean;
    readonly privateFileAccess: PrivateFileAccess | undefined;
    readonly composer: ComposerPolicy;
  },
) {
  const explicit = yield* Effect.all(options.files.map(parseSourceFilePath));
  const snapshotBoundary = yield* invocationSnapshotBoundary(options.privateFileAccess);
  return yield* withConsistentRootRead(appRoot, { readOnly: options.readOnly, snapshotBoundary }, () =>
    Effect.gen(function* () {
      const { files, canonicalOnly } = yield* discoverSourceFiles(appRoot);
      yield* rejectUndiscoveredSources(appRoot, files, explicit);
      const capture = yield* readTranslateDocuments(appRoot, orderSourcePaths(files), {
        explicit,
        composer: options.composer,
      });
      return { ...capture, explicit, canonicalOnly };
    }),
  ).pipe(
    mapFailures((cause) =>
      cause._tag === "ConfigTranslateError"
        ? cause
        : new ConfigTranslateError({
            message: `Translation ${cause.phase}/${cause.reason}: ${cause.path}`,
            cause: cause.cause,
            remediation: cause.remediation,
          }),
    ),
  );
});
