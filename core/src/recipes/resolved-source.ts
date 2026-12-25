import { Effect, Result } from "effect";
import { type FlattenRecipeOptions, flattenRecipe } from "./manifest/flatten";
import { parseRecipeYaml } from "./manifest/parser";
import type { ResolvedRecipe } from "./source";
import { resolveRecipeDeclarationPath } from "./source-declaration-path";
import { validateRecipeSourceObject } from "./source-parse";
import { recipeTransportEvidence } from "./source-support";

export const resolveRecipeSource = Effect.fn("RecipeSource.resolve")(function* (
  resolved: ResolvedRecipe,
  context: FlattenRecipeOptions,
) {
  const parsed =
    resolved.authoredSource ??
    (yield* parseRecipeYaml({ source: resolved.source, content: resolved.manifestYaml }).pipe(
      Effect.flatMap((value) => validateRecipeSourceObject(resolved.source, value)),
    ));
  const transport = recipeTransportEvidence(resolved);
  const resolution = yield* flattenRecipe(resolved.source, parsed, {
    ...context,
    content: resolved.sourceContent ?? resolved.manifestYaml,
    evaluation: resolved.evaluation ?? "declarative",
    ...(transport === undefined ? {} : { transport }),
    ...(resolved.acquisitionRoot === undefined
      ? {}
      : {
          allowRecipeTs: false,
          jailRoot: resolved.acquisitionRoot,
        }),
  });
  for (const { value, origin, prefix } of resolution.files) {
    if (origin.kind !== "directory") continue;
    const path = yield* Effect.result(resolveRecipeDeclarationPath(origin, value.src, [...prefix, "src"]));
    if (Result.isSuccess(path)) continue;
    // Compiling reports this asset together with every other failure in the chain.
    const { compileResolvedRecipe } = yield* Effect.promise(() => import("./compiled-source"));
    yield* compileResolvedRecipe(resolution);
    return yield* Effect.fail(path.failure);
  }
  return resolution;
});
