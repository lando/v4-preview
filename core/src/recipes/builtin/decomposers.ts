import { BUNDLED_RECIPES } from "@lando/scaffold/bundled-recipes";
import { AbsolutePath } from "@lando/sdk/schema";
import { Schema } from "effect";
import {
  type CompiledRecipeDecomposerFactory,
  makeCompiledRecipeDecomposer,
} from "../compiled-decomposer.ts";

const appRoot = Schema.decodeUnknownSync(AbsolutePath)("/");
// The catalog keeps factories, not compiled renderers; the renderer belongs to the caller.
export const BUILTIN_RECIPE_DECOMPOSERS: ReadonlyMap<string, CompiledRecipeDecomposerFactory> = new Map(
  BUNDLED_RECIPES.map(({ id, manifest, source }): [string, CompiledRecipeDecomposerFactory] => [
    id,
    (ports) => makeCompiledRecipeDecomposer(manifest, { source, appRoot })(ports),
  ]),
);
export const lookupRecipeDecomposer = (recipeId: string): CompiledRecipeDecomposerFactory | undefined =>
  BUILTIN_RECIPE_DECOMPOSERS.get(recipeId);
export const builtinRecipeDecomposerIds = (): readonly string[] => [...BUILTIN_RECIPE_DECOMPOSERS.keys()];
