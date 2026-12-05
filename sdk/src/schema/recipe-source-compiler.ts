import { Result, Schema } from "effect";
import { canonicalJson, sha256Hex } from "../digest/index.ts";
import type { RecipeSecretDispositionError } from "../errors/recipe.ts";
import { validateRecipeSecretPrompts } from "../recipes/secret-disposition.ts";
import { SNAPSHOT_RENDER_BUDGET, validateSnapshotTemplate } from "../recipes/snapshot-template.ts";
import type { RecipeManifest } from "./recipe.ts";
import { RecipeContentDigest } from "./recipe-identity.ts";
import type { RecipeSnapshot } from "./recipe-snapshot.ts";
import { RecipeSource, RecipeSourceCompileContext } from "./recipe-source.ts";
import {
  type RecipeSourceCompileError,
  recipeSchemaFailure,
  recipeSourceFailure,
} from "./recipe-source-error.ts";
import { compileSourceCondition, compileSourceLayers } from "./recipe-source-layers.ts";
import { compileSourceOptions } from "./recipe-source-options.ts";

export type { RecipeSourceCompileContext } from "./recipe-source.ts";
export { RecipeSourceCompileError } from "./recipe-source-error.ts";
export { RECIPE_SOURCE_VARIANT_BUDGET } from "./recipe-source-layers.ts";
export type CompiledRecipeManifest = RecipeManifest & { readonly snapshot: RecipeSnapshot };

const secretDiagnostic = (source: RecipeSource, error: RecipeSecretDispositionError) => {
  const option = source.options?.[error.promptName];
  if (option?.type?.kind !== "secret") {
    for (const [index, action] of (source.postInit ?? []).entries()) {
      if (action.type !== "command" && action.type !== "bun") continue;
      if (action.stdin?.prompt === error.promptName)
        return recipeSourceFailure(
          source.id,
          "secret-invalid",
          ["postInit", index, "stdin", "prompt"],
          error.message,
        );
      for (const [key, name] of Object.entries(action.secretEnv ?? {}))
        if (name === error.promptName)
          return recipeSourceFailure(
            source.id,
            "secret-invalid",
            ["postInit", index, "secretEnv", key],
            error.message,
          );
    }
  }
  const path = ["options", error.promptName, "disposition"];
  switch (error.reason) {
    case "missing":
      return recipeSourceFailure(source.id, "secret-invalid", path, "Secret option requires a disposition.");
    case "multiple":
      return recipeSourceFailure(
        source.id,
        "secret-invalid",
        path,
        "Secret option has conflicting dispositions or action bindings.",
      );
    case "default-value":
      return recipeSourceFailure(
        source.id,
        "secret-invalid",
        ["options", error.promptName, "default"],
        "Secret option cannot have a default.",
      );
    case "sink-unresolved":
      return recipeSourceFailure(
        source.id,
        "secret-invalid",
        path,
        "Secret disposition does not resolve to a matching sink.",
      );
    case "sink-ambiguous":
      return recipeSourceFailure(
        source.id,
        "secret-invalid",
        path,
        "Secret disposition matches more than one action sink.",
      );
    default:
      return error.reason satisfies never;
  }
};

/** Pure boundary compiler. Acquisition supplies portable evidence, never roots or runtime answers. */
export const compileRecipeSource = (
  input: unknown,
  context: RecipeSourceCompileContext,
): Result.Result<CompiledRecipeManifest, RecipeSourceCompileError> => {
  const parsed = Schema.decodeUnknownResult(RecipeSource)(input, { onExcessProperty: "error" });
  if (Result.isFailure(parsed))
    return Result.fail(
      recipeSchemaFailure(
        "",
        "source-invalid",
        parsed.failure.issue,
        input,
        (path) => path,
        "Recipe source is invalid.",
      ),
    );
  const source = parsed.success;
  const evidence = Schema.decodeUnknownResult(RecipeSourceCompileContext)(context, {
    onExcessProperty: "error",
  });
  if (Result.isFailure(evidence))
    return Result.fail(
      recipeSchemaFailure(
        source.id,
        "source-invalid",
        evidence.failure.issue,
        context,
        (path) => ["context", ...path],
        "Recipe compilation context is invalid.",
      ),
    );
  const options = compileSourceOptions(source);
  if (Result.isFailure(options)) return Result.fail(options.failure);
  const layers = evidence.success.configLayers ?? [{ config: source.config }, ...(source.variants ?? [])];
  const expression = compileSourceLayers(source, layers, evidence.success.configLayers !== undefined);
  if (Result.isFailure(expression)) return Result.fail(expression.failure);
  const template = { expression: expression.success };
  const snapshotValidation = validateSnapshotTemplate(source.id, template);
  if (Result.isFailure(snapshotValidation))
    return Result.fail(
      recipeSourceFailure(
        source.id,
        "template-invalid",
        ["config"],
        snapshotValidation.failure.reason === "depth-exceeded"
          ? `Composed configuration exceeds the snapshot expression depth limit of ${SNAPSHOT_RENDER_BUDGET.maxDepth}.`
          : "Composed configuration contains an expression not supported by snapshot templates.",
      ),
    );
  const {
    config: _config,
    variants: _variants,
    options: _options,
    package: _package,
    files: declaredFiles,
    ...metadata
  } = source;
  const files = declaredFiles?.flatMap((file) => ("drop" in file ? [] : [file]));
  const manifest = {
    ...metadata,
    ...(files === undefined ? {} : { files }),
    prompts: options.success.prompts,
  };
  const secrets = validateRecipeSecretPrompts(manifest);
  if (Result.isFailure(secrets)) return Result.fail(secretDiagnostic(source, secrets.failure));
  for (const [index, entry] of (source.files ?? []).entries()) {
    if ("drop" in entry || entry.when === undefined) continue;
    const condition = compileSourceCondition(source, entry.when, ["files", index, "when"]);
    if (Result.isFailure(condition)) return Result.fail(condition.failure);
  }
  for (const [index, entry] of (source.postInit ?? []).entries()) {
    if (entry.when === undefined) continue;
    const condition = compileSourceCondition(source, entry.when, ["postInit", index, "when"]);
    if (Result.isFailure(condition)) return Result.fail(condition.failure);
  }
  const destinations = new Set<string>();
  for (const [index, asset] of evidence.success.assets.entries()) {
    if (destinations.has(asset.dest))
      return Result.fail(
        recipeSourceFailure(
          source.id,
          "asset-invalid",
          ["context", "assets", index, "dest"],
          "Asset destination is duplicated.",
        ),
      );
    destinations.add(asset.dest);
  }
  const fileDestinations = new Set<string>();
  for (const [index, file] of (source.files ?? []).entries()) {
    if ("drop" in file) continue;
    const asset = evidence.success.assets.find((entry) => entry.dest === file.dest);
    if (asset === undefined || fileDestinations.has(file.dest))
      return Result.fail(
        recipeSourceFailure(
          source.id,
          "asset-invalid",
          ["files", index, "dest"],
          asset === undefined ? "File has no observed asset digest." : "File destination is duplicated.",
        ),
      );
    fileDestinations.add(file.dest);
  }
  const assets = evidence.success.assets
    .map((asset) => {
      const file = files?.find((entry) => entry.dest === asset.dest);
      return file === undefined
        ? asset
        : {
            dest: asset.dest,
            digest: asset.digest,
            ...(file.mode === undefined ? {} : { mode: file.mode }),
            ...(file.template === undefined ? {} : { template: file.template }),
          };
    })
    .sort((left, right) => (left.dest < right.dest ? -1 : left.dest > right.dest ? 1 : 0));
  const contentDigest = Schema.decodeUnknownSync(RecipeContentDigest)(
    `sha256:${sha256Hex(
      canonicalJson({
        source: { ...source, extends: undefined, config: undefined, variants: undefined },
        configLayers: layers,
        optionTypes: options.success.optionTypes,
        defaults: options.success.defaults,
        assets,
        ...(evidence.success.inputs === undefined ? {} : { inputs: evidence.success.inputs }),
        parents: evidence.success.parents ?? [],
      }),
    )}`,
  );
  return Result.succeed({
    ...manifest,
    snapshot: {
      identity: {
        sourceKind: evidence.success.sourceKind,
        packageName: evidence.success.packageName,
        recipeId: source.id,
        manifestVersion: source.version,
        contentDigest,
      },
      optionTypes: options.success.optionTypes,
      defaults: options.success.defaults,
      template,
      assets,
    },
  });
};
