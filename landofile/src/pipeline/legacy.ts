import { mapFailures } from "@lando/sdk/command-result";
import type {
  Lando3LandofileDetected,
  LandofileDialectMixError,
  LandofileParseError,
  LandofileValidationError,
} from "@lando/sdk/errors";
import { Effect, Option, Result } from "effect";
import { landofileLayerPaths } from "../layers.ts";
import {
  dialectMixError,
  inspectLegacyFailure,
  isDuplicateKeyFailure,
  legacyLoadFailure,
} from "../legacy-load-failure.ts";
import type { LandofileLoadContext } from "../load-context.ts";
import type { LandofileEvaluationInputs } from "../ports.ts";
import type { SourceDocument } from "../provenance.ts";
import { readFileContent } from "../source.ts";

export interface DialectLoadContext {
  readonly appRoot: string;
  readonly documents: readonly SourceDocument[];
  readonly inputs?: Partial<LandofileEvaluationInputs> | undefined;
  readonly runtime?: Omit<LandofileLoadContext, "layer"> | undefined;
}

export const classifyLoadFailure = Effect.fnUntraced(function* (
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
  if (layer.layer === "canonical")
    return yield* legacyLoadFailure(error, content, { appRoot, sourceFile: file });
  const inspected = yield* inspectLegacyFailure(file, content);
  if (Option.isNone(inspected)) return yield* Effect.fail(error);
  const { signals, hasConfig } = inspected.value;
  if (signals.length === 0 && !hasConfig) return yield* Effect.fail(error);
  const { checkCanonicalLandofile } = yield* Effect.promise(() => import("../root-compile.ts"));
  const canonical = yield* checkCanonicalLandofile(context);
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
    }
    return yield* Effect.fail(error);
  }
  if (signals.length === 0 && !canonical.success.namesRecipe) return yield* Effect.fail(error);
  return yield* dialectMixError(appRoot, canonical.success.file, file);
});
