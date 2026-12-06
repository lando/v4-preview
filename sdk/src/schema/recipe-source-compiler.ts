import { Result, Schema } from "effect";
import { canonicalJson, sha256Hex } from "../digest/index.ts";
import type { RecipeSecretDispositionError } from "../errors/recipe.ts";
import type { ExpressionNode } from "../expressions/ast.ts";
import { validateRecipeSecretPrompts } from "../recipes/secret-disposition.ts";
import { SNAPSHOT_RENDER_BUDGET, validateSnapshotTemplate } from "../recipes/snapshot-template.ts";
import type { RecipeManifest } from "./recipe.ts";
import { RecipeContentDigest } from "./recipe-identity.ts";
import type { RecipeSnapshot } from "./recipe-snapshot.ts";
import { RecipeSource, RecipeSourceCompileContext } from "./recipe-source.ts";
import {
  type RecipeCompileIssue,
  type RecipeSourceCompileError,
  collectedIssues,
  recipeCompileError,
  recipeIssue,
  recipeSchemaIssues,
} from "./recipe-source-error.ts";
import { compileSourceCondition, compileSourceLayers } from "./recipe-source-layers.ts";
import { compileSourceOptions } from "./recipe-source-options.ts";

export type { RecipeSourceCompileContext } from "./recipe-source.ts";
export { RecipeSourceCompileError } from "./recipe-source-error.ts";
export { RECIPE_SOURCE_VARIANT_BUDGET } from "./recipe-source-layers.ts";
export type CompiledRecipeManifest = RecipeManifest & { readonly snapshot: RecipeSnapshot };

const secretIssue = (source: RecipeSource, error: RecipeSecretDispositionError): RecipeCompileIssue => {
  const issue = (path: readonly (string | number)[], message: string) =>
    recipeIssue("secret-invalid", path, message);
  const option = source.options?.[error.promptName];
  if (option?.type?.kind !== "secret") {
    for (const [index, action] of (source.postInit ?? []).entries()) {
      if (action.type !== "command" && action.type !== "bun") continue;
      if (action.stdin?.prompt === error.promptName)
        return issue(["postInit", index, "stdin", "prompt"], error.message);
      for (const [key, name] of Object.entries(action.secretEnv ?? {}))
        if (name === error.promptName) return issue(["postInit", index, "secretEnv", key], error.message);
    }
  }
  const path = ["options", error.promptName, "disposition"];
  switch (error.reason) {
    case "missing":
      return issue(path, "Secret option requires a disposition.");
    case "multiple":
      return issue(path, "Secret option has conflicting dispositions or action bindings.");
    case "default-value":
      return issue(["options", error.promptName, "default"], "Secret option cannot have a default.");
    case "sink-unresolved":
      return issue(path, "Secret disposition does not resolve to a matching sink.");
    case "sink-ambiguous":
      return issue(path, "Secret disposition matches more than one action sink.");
    default:
      return error.reason satisfies never;
  }
};

const conditionIssues = (source: RecipeSource): RecipeCompileIssue[] =>
  (["files", "postInit"] as const).flatMap((collection) =>
    (source[collection] ?? []).flatMap((entry, index) => {
      if ("drop" in entry || entry.when === undefined) return [];
      const condition = compileSourceCondition(source, entry.when, [collection, index, "when"]);
      return Result.isFailure(condition) ? [condition.failure] : [];
    }),
  );

const assetIssues = (source: RecipeSource, assets: RecipeSourceCompileContext["assets"]) => {
  const issues: RecipeCompileIssue[] = [];
  const destinations = new Set<string>();
  for (const [index, asset] of assets.entries()) {
    if (destinations.has(asset.dest))
      issues.push(
        recipeIssue(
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
    if (!destinations.has(file.dest))
      issues.push(
        recipeIssue("asset-invalid", ["files", index, "dest"], "File has no observed asset digest."),
      );
    else if (fileDestinations.has(file.dest))
      issues.push(recipeIssue("asset-invalid", ["files", index, "dest"], "File destination is duplicated."));
    fileDestinations.add(file.dest);
  }
  return issues;
};

const snapshotIssue = (source: RecipeSource, expression: ExpressionNode): RecipeCompileIssue | undefined => {
  const validation = validateSnapshotTemplate(source.id, { expression });
  if (Result.isSuccess(validation)) return undefined;
  return recipeIssue(
    "template-invalid",
    ["config"],
    validation.failure.reason === "depth-exceeded"
      ? `Composed configuration exceeds the snapshot expression depth limit of ${SNAPSHOT_RENDER_BUDGET.maxDepth}.`
      : "Composed configuration contains an expression not supported by snapshot templates.",
  );
};

/**
 * Pure boundary compiler. Acquisition supplies portable evidence, never roots or runtime answers.
 * Decoding the source and its context are prerequisites; after them every independent check runs
 * and the error lists all of their issues. Secret checks need cleanly compiled options and the
 * snapshot needs cleanly compiled layers, so each runs only when its input compiled.
 */
export const compileRecipeSource = (
  input: unknown,
  context: RecipeSourceCompileContext,
): Result.Result<CompiledRecipeManifest, RecipeSourceCompileError> => {
  const parsed = Schema.decodeUnknownResult(RecipeSource)(input, {
    onExcessProperty: "error",
    errors: "all",
  });
  if (Result.isFailure(parsed))
    return Result.fail(
      recipeCompileError(
        "",
        undefined,
        recipeSchemaIssues(
          "source-invalid",
          parsed.failure.issue,
          input,
          (path) => path,
          "Recipe source is invalid.",
        ),
      ),
    );
  const source = parsed.success;
  const evidence = Schema.decodeUnknownResult(RecipeSourceCompileContext)(context, {
    onExcessProperty: "error",
    errors: "all",
  });
  if (Result.isFailure(evidence))
    return Result.fail(
      recipeCompileError(
        source.id,
        source,
        recipeSchemaIssues(
          "source-invalid",
          evidence.failure.issue,
          context,
          (path) => ["context", ...path],
          "Recipe compilation context is invalid.",
        ),
      ),
    );
  const options = compileSourceOptions(source);
  const layers = evidence.success.configLayers ?? [{ config: source.config }, ...(source.variants ?? [])];
  const expression = compileSourceLayers(source, layers, evidence.success.configLayers !== undefined);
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
    prompts: options.prompts,
  };
  const secrets = options.issues.length === 0 ? validateRecipeSecretPrompts(manifest) : undefined;
  const independent = [
    ...options.issues,
    ...conditionIssues(source),
    ...assetIssues(source, evidence.success.assets),
    ...(secrets !== undefined && Result.isFailure(secrets)
      ? secrets.failure.map((error) => secretIssue(source, error))
      : []),
  ];
  if (Result.isFailure(expression))
    return Result.fail(recipeCompileError(source.id, source, [...expression.failure, ...independent]));
  const snapshot = snapshotIssue(source, expression.success);
  const issues = collectedIssues([...independent, ...(snapshot === undefined ? [] : [snapshot])]);
  if (issues !== undefined) return Result.fail(recipeCompileError(source.id, source, issues));
  const template = { expression: expression.success };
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
        optionTypes: options.optionTypes,
        defaults: options.defaults,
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
      optionTypes: options.optionTypes,
      defaults: options.defaults,
      template,
      assets,
    },
  });
};
