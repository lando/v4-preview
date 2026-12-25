import type { RecipeManifestValidationError } from "@lando/sdk/errors";
import { type CompiledRecipeManifest, compileRecipeSource } from "@lando/sdk/recipes";
import type { RecipeFile, RecipeProducer, RecipeSnapshot, ValidationIssue } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { type CompositionFailure, chainDiagnostic } from "./compile-diagnostics.ts";
import { type ObservedRecipeContent, makeRecipeContentObserver } from "./compiled-source-assets.ts";
import { composeRecipeSources } from "./manifest/merge.ts";
import type { ResolvedRecipeEntry, ResolvedRecipeSource } from "./resolved-source-types.ts";

export type CompiledRecipeFile = Omit<ResolvedRecipeEntry<RecipeFile>, "declaration"> & ObservedRecipeContent;

export interface CompiledRecipe {
  readonly manifest: CompiledRecipeManifest;
  readonly snapshot: RecipeSnapshot;
  readonly producer: RecipeProducer;
  readonly parents: readonly RecipeProducer[];
  readonly historyEligible: boolean;
  readonly files: readonly CompiledRecipeFile[];
}

const freezeRecipeData = <T>(value: T): T => {
  if (value !== null && typeof value === "object") {
    for (const entry of Object.values(value)) freezeRecipeData(entry);
    Object.freeze(value);
  }
  return value;
};

/**
 * Observe once, compile parent-first, and retain the exact bytes preparation consumes. Every recipe in
 * the chain is compiled even after one fails, so one run reports each recipe's independent findings.
 */
export const compileResolvedRecipe = Effect.fn("RecipeSource.compileResolved")(function* (
  resolution: ResolvedRecipeSource,
): Effect.fn.Return<CompiledRecipe, RecipeManifestValidationError> {
  const observe = makeRecipeContentObserver();
  const parents: RecipeProducer[] = [];
  const failures: CompositionFailure[] = [];
  const compile = Effect.fnUntraced(function* (current: ResolvedRecipeSource) {
    const files: CompiledRecipeFile[] = [];
    const unreadable = new Map<number, ValidationIssue>();
    for (const [index, { declaration: _declaration, ...entry }] of current.files.entries()) {
      const path = ["files", index, "src"];
      const observation = yield* Effect.result(observe(entry.origin, entry.value, path));
      if (Result.isFailure(observation)) {
        const { message, issues } = observation.failure;
        const suggestion = issues[0]?.message;
        unreadable.set(index, {
          reason: "asset-invalid",
          path,
          message,
          ...(suggestion === undefined ? {} : { suggestion }),
        });
        continue;
      }
      const observed = observation.success;
      files.push(
        Object.freeze({
          ...freezeRecipeData(structuredClone(entry)),
          get content() {
            return observed.content;
          },
          digest: observed.digest,
        }),
      );
    }
    const bundled = current.sources.at(-1)?.origin.kind === "bundled";
    const compiled = compileRecipeSource(current.source, {
      sourceKind: bundled ? "bundled" : "local",
      packageName: bundled ? `@lando/recipe-${current.source.id}` : (current.source.package ?? "local"),
      assets: files.map(({ value, digest }) => ({ dest: value.dest, digest })),
      configLayers: current.configLayers.map(({ value }) => value),
      parents,
    });
    if (Result.isFailure(compiled)) {
      failures.push({ resolution: current, error: compiled.failure, unreadable });
      return undefined;
    }
    const manifest = compiled.success;
    return {
      manifest: freezeRecipeData(manifest),
      snapshot: manifest.snapshot,
      producer: manifest.snapshot.identity,
      parents: Object.freeze([...parents]),
      historyEligible: current.historyEligible,
      files: Object.freeze(files),
    };
  });
  for (const [index, source] of resolution.sources.slice(0, -1).entries()) {
    const ancestor = yield* compile(composeRecipeSources(resolution.sources.slice(0, index), source));
    if (ancestor !== undefined) parents.push(ancestor.producer);
  }
  const requested = yield* compile(resolution);
  if (requested === undefined || failures.length > 0)
    return yield* Effect.fail(chainDiagnostic(resolution, failures));
  return Object.freeze(requested);
});

/** Public manifest service projection; init consumers use the richer artifact directly. */
export const compileResolvedRecipeSource = (
  resolution: ResolvedRecipeSource,
): Effect.Effect<CompiledRecipeManifest, RecipeManifestValidationError> =>
  compileResolvedRecipe(resolution).pipe(Effect.map(({ manifest }) => manifest));
