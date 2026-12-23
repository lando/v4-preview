/** Pure recipe identity, snapshot, migration, option, and secret contract logic. */
import { Result } from "effect";
import type { RecipeManifest } from "../schema/recipe.ts";
import type { RecipeSourceKind } from "../schema/recipe-identity.ts";
import { validateMigrationChain } from "./migration-chain.ts";
import { recipeMigratability } from "./option-types.ts";

export {
  type CompiledRecipeManifest,
  type RecipeSourceCompileContext,
  RecipeSourceCompileError,
  compileRecipeSource,
} from "../schema/recipe-source-compiler.ts";
export { generatedRecipeConfig } from "../schema/recipe-source-layers.ts";
export * from "./content-digest.ts";
export {
  canonicalJson,
  classifyHunk,
  deriveHunkId,
  selectMigrationPath,
  validateMigrationChain,
} from "./migration-chain.ts";
export * from "./option-types.ts";
export * from "./provenance.ts";
export * from "./secret-disposition.ts";
export { mergeRecipeLayers, selectRecipeVariants } from "./select-variants.ts";
export * from "./snapshot-template.ts";

/**
 * Extend snapshot migratability with full declarative migration-chain validation.
 * Invalid histories expose their specific chain reason and tagged error; recipes
 * without migration history can still be migratable at their initial snapshot.
 */
export const fullRecipeMigratability = (manifest: RecipeManifest, sourceKind: RecipeSourceKind) => {
  const result = recipeMigratability(manifest, sourceKind);
  if (result.status === "nonmigratable" || manifest.snapshot === undefined) return result;
  const chain = validateMigrationChain(manifest.snapshot.identity, manifest.migrations ?? []);
  return Result.isFailure(chain)
    ? { status: "nonmigratable" as const, reason: chain.failure.reason, error: chain.failure }
    : result;
};
