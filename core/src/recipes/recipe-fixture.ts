import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LANDOFILE_NAME } from "@lando/landofile/discovery";
import { mapFailures } from "@lando/sdk/command-result";
import { mergeLandofiles, parseLandofile } from "@lando/sdk/landofile";
import { RecipeId, RecipeOptionValue } from "@lando/sdk/schema";
import type { ConfigTranslatorShape } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { BUNDLED_RECIPE_SOURCES } from "./builtin/source-catalog.ts";
import { resolveBundledRecipeSource } from "./bundled-resolution.ts";
import { compileResolvedRecipe } from "./compiled-source.ts";
import { prepareRecipeInit } from "./prepared-init.ts";

export const RecipeFixtureSpec = Schema.Struct({
  recipe: RecipeId,
  name: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
  answers: Schema.optionalKey(Schema.Record(Schema.String, RecipeOptionValue)),
  overlay: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
export type RecipeFixtureSpec = typeof RecipeFixtureSpec.Type;

export class RecipeFixtureError extends Schema.TaggedError<RecipeFixtureError>()("RecipeFixtureError", {
  specPath: Schema.String,
  stage: Schema.Literals(["parse", "render", "merge", "encode"]),
  message: Schema.String,
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
}) {}

export interface RecipeFixtureRequest {
  readonly specPath: string;
  readonly content: string;
  readonly repositoryRoot: string;
  readonly encoder: ConfigTranslatorShape;
}

const specError = (
  specPath: string,
  stage: RecipeFixtureError["stage"],
  message: string,
  remediation: string,
): RecipeFixtureError =>
  new RecipeFixtureError({
    specPath,
    stage,
    message: `${specPath}: ${message}`,
    remediation,
  });

const parseSpec = (request: RecipeFixtureRequest) =>
  parseLandofile({
    file: request.specPath,
    cwd: request.repositoryRoot,
    content: request.content,
  }).pipe(
    mapFailures((error) =>
      specError(
        request.specPath,
        "parse",
        `Could not parse the recipe fixture spec: ${error.message}`,
        error.remediation,
      ),
    ),
    Effect.flatMap((parsed) =>
      Schema.decodeUnknownEffect(RecipeFixtureSpec)(parsed, { onExcessProperty: "error" }).pipe(
        mapFailures((error) =>
          specError(
            request.specPath,
            "parse",
            `Invalid recipe fixture spec: ${error.message}`,
            "Use only recipe, name, and optional answers and overlay keys; see docs/contributing/guide-authoring.md#derive-a-fixture-from-a-recipe.",
          ),
        ),
      ),
    ),
  );

const renderLandofile = Effect.fnUntraced(function* (
  request: RecipeFixtureRequest,
  spec: RecipeFixtureSpec,
  encoder: ConfigTranslatorShape,
) {
  const resolution = yield* resolveBundledRecipeSource(BUNDLED_RECIPE_SOURCES, spec.recipe).pipe(
    mapFailures((error) =>
      specError(
        request.specPath,
        "render",
        error.message,
        `Choose a bundled recipe id: ${[...BUNDLED_RECIPE_SOURCES.keys()].sort().join(", ")}.`,
      ),
    ),
  );
  const compiled = yield* compileResolvedRecipe(resolution).pipe(
    mapFailures((error) => specError(request.specPath, "render", error.message, error.remediation)),
  );
  const prepared = yield* prepareRecipeInit({
    compiled,
    appRoot: join(tmpdir(), `lando-recipe-fixture-${randomUUID()}`, spec.name),
    appName: spec.name,
    answers: spec.answers ?? {},
    encoder,
  }).pipe(mapFailures((error) => specError(request.specPath, "render", error.message, error.remediation)));
  if (prepared.status === "requires-input") {
    return yield* Effect.fail(
      specError(
        request.specPath,
        "render",
        `Recipe "${spec.recipe}" requires answers: ${prepared.missing.join(", ")}.`,
        "Add the missing options under `answers` in the recipe fixture spec.",
      ),
    );
  }
  const output = prepared.outputs.find(({ destination }) => destination === LANDOFILE_NAME);
  if (output === undefined) {
    return yield* Effect.fail(
      specError(
        request.specPath,
        "render",
        `Recipe "${spec.recipe}" did not render ${LANDOFILE_NAME}.`,
        "Fix the bundled recipe output and retry `bun run codegen`.",
      ),
    );
  }
  return new TextDecoder().decode(output.content);
});

export const renderRecipeFixture = Effect.fn("RecipeFixture.render")(function* (
  request: RecipeFixtureRequest,
): Effect.fn.Return<string, RecipeFixtureError> {
  const spec = yield* parseSpec(request);
  const baseText = yield* renderLandofile(request, spec, request.encoder);
  const base = yield* parseLandofile({
    file: join(dirname(request.specPath), LANDOFILE_NAME),
    cwd: request.repositoryRoot,
    content: baseText,
  }).pipe(
    mapFailures((error) =>
      specError(
        request.specPath,
        "render",
        `Rendered Landofile did not parse: ${error.message}`,
        "Fix the bundled recipe output and retry `bun run codegen`.",
      ),
    ),
  );
  const merged = yield* Effect.try({
    try: () => mergeLandofiles([base, spec.overlay ?? {}]),
    catch: (cause) =>
      specError(
        request.specPath,
        "merge",
        `Could not merge the overlay into the recipe Landofile: ${cause instanceof Error ? cause.message : String(cause)}`,
        "Fix the overlay mapping and retry `bun run codegen`.",
      ),
  });
  const encode = request.encoder.encode;
  if (encode === undefined) {
    return yield* Effect.fail(
      specError(
        request.specPath,
        "encode",
        "The bundled lando4 encoder cannot encode Landofiles.",
        "Run `bun run codegen:bundled-plugins`, then retry `bun run codegen`.",
      ),
    );
  }
  const encoded = yield* Effect.suspend(() => encode({ context: merged, fragment: merged })).pipe(
    mapFailures((error) =>
      specError(
        request.specPath,
        "encode",
        `Could not encode the merged Landofile: ${error.message}`,
        error.remediation,
      ),
    ),
  );
  return encoded.text;
});
