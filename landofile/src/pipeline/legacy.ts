import { mapFailures } from "@lando/sdk/command-result";
import type {
  Lando3LandofileDetected,
  LandofileDialectMixError,
  LandofileParseError,
  LandofileValidationError,
} from "@lando/sdk/errors";
import { Effect, Option, Result } from "effect";
import type { CanonicalCheckInput, checkCanonicalLandofile } from "../canonical-check.ts";
import { landofileLayerPaths } from "../layers.ts";
import {
  dialectMixError,
  inspectLegacyFailure,
  isDuplicateKeyFailure,
  legacyLoadFailure,
  withLando3Hint,
} from "../legacy-load-failure.ts";
import type { SourceDocument } from "../provenance.ts";
import { readFileContent } from "../source.ts";

export interface DialectLoadContext extends CanonicalCheckInput {
  readonly checkCanonicalLandofile: typeof checkCanonicalLandofile;
}

const fileNamingRecipe = Effect.fnUntraced(function* (documents: readonly SourceDocument[]) {
  for (const document of documents) {
    if (document.include !== undefined || document.form !== "yaml") continue;
    const inspected = yield* inspectLegacyFailure(document.file, document.content);
    if (Option.isSome(inspected) && inspected.value.signals.includes("recipe-name")) return document;
  }
  return undefined;
});

const hasCanonicalFile = (appRoot: string) =>
  Effect.promise(async () => {
    const canonical = landofileLayerPaths(appRoot).find(({ layer }) => layer === "canonical");
    if (canonical === undefined) return false;
    const { yamlPath, typescriptPath } = canonical;
    return (await Bun.file(yamlPath).exists()) || (await Bun.file(typescriptPath).exists());
  });

const classify = Effect.fnUntraced(function* (
  error: LandofileParseError | LandofileValidationError,
  context: DialectLoadContext,
): Effect.fn.Return<
  never,
  LandofileParseError | LandofileValidationError | Lando3LandofileDetected | LandofileDialectMixError
> {
  if (isDuplicateKeyFailure(error)) return yield* Effect.fail(error);
  const { appRoot, documents } = context;
  const file = error._tag === "LandofileValidationError" ? error.file : error.filePath;
  const layer = landofileLayerPaths(appRoot).find(({ yamlPath }) => yamlPath === file);
  if (layer === undefined) return yield* Effect.fail(error);
  const retained = documents.find((source) => source.file === file);
  const content = retained?.content ?? (yield* readFileContent(file).pipe(mapFailures(() => error))).content;
  const wholeApp = { appRoot, needsWholeApp: true } as const;
  const inspected = yield* inspectLegacyFailure(file, content);
  if (layer.layer === "canonical") {
    // Lando 3 joined these, so one file can name the recipe that another configures.
    const needsRecipe =
      Option.isSome(inspected) && inspected.value.hasConfig && inspected.value.signals.length === 0;
    const named = needsRecipe ? yield* fileNamingRecipe(documents) : undefined;
    return yield* named === undefined
      ? legacyLoadFailure(error, content, { appRoot, sourceFile: file })
      : legacyLoadFailure(error, named.content, { ...wholeApp, sourceFile: named.file });
  }
  if (Option.isNone(inspected)) return yield* Effect.fail(error);
  const { signals, hasConfig } = inspected.value;
  if (signals.length === 0 && !hasConfig) return yield* Effect.fail(error);
  if (signals.length > 0 && !(yield* hasCanonicalFile(appRoot)))
    return yield* legacyLoadFailure(error, content, { ...wholeApp, sourceFile: file });
  const canonical = yield* context.checkCanonicalLandofile(context);
  if (Result.isFailure(canonical)) {
    const failure = canonical.failure;
    if (failure._tag === "Lando3LandofileDetected") return yield* Effect.fail(failure);
    const source = documents.find(({ layer, form }) => layer === "canonical" && form === "yaml");
    if (
      source !== undefined &&
      (failure._tag === "LandofileParseError" || failure._tag === "LandofileValidationError")
    ) {
      const classified = yield* legacyLoadFailure(failure, source.content, {
        appRoot,
        sourceFile: source.file,
      }).pipe(Effect.result);
      if (Result.isFailure(classified) && classified.failure._tag === "Lando3LandofileDetected")
        return yield* Effect.fail(classified.failure);
      const configured = yield* inspectLegacyFailure(source.file, source.content);
      if (signals.includes("recipe-name") && Option.isSome(configured) && configured.value.hasConfig)
        return yield* legacyLoadFailure(error, content, { ...wholeApp, sourceFile: file });
    }
    return yield* Effect.fail(error);
  }
  if (signals.length === 0 && !canonical.success.namesRecipe) return yield* Effect.fail(error);
  return yield* dialectMixError(appRoot, canonical.success.file, file);
});

export const classifyLoadFailure = (
  error: LandofileParseError | LandofileValidationError,
  context: DialectLoadContext,
) =>
  classify(error, context).pipe(
    Effect.catch(
      Effect.fnUntraced(function* (failure) {
        if (failure !== error || isDuplicateKeyFailure(error)) return yield* Effect.fail(failure);
        const file = error._tag === "LandofileValidationError" ? error.file : error.filePath;
        if (!landofileLayerPaths(context.appRoot).some(({ yamlPath }) => yamlPath === file))
          return yield* Effect.fail(failure);
        const retained = context.documents.find((source) => source.file === file);
        const content =
          retained?.content ?? (yield* readFileContent(file).pipe(mapFailures(() => failure))).content;
        const inspected = yield* inspectLegacyFailure(file, content);
        return yield* Effect.fail(
          Option.isSome(inspected) && inspected.value.couldBeLando3 ? withLando3Hint(error) : failure,
        );
      }),
    ),
  );
