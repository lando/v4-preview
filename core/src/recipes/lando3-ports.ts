import { createStandaloneRedactor } from "@lando/redaction/service";
import type { RecipeSnapshot } from "@lando/sdk/schema";
import type { Redactor } from "@lando/sdk/secrets";
import type { RecipeDecomposerFactory } from "@lando/sdk/services";

/** Lazily assembles the translator ports the bundled lando3 frontend closes over. */
export const loadLando3TranslatorPorts = async <Facts>(
  serviceFacts: () => Facts,
  redactor?: Redactor,
  sourceEnv: Readonly<Record<string, string | undefined>> = process.env,
): Promise<{
  readonly decomposers: ReadonlyMap<string, RecipeDecomposerFactory>;
  readonly recipeOptions: ReadonlyMap<string, RecipeSnapshot>;
  readonly redactor: Redactor;
  readonly serviceFacts: Facts;
}> => {
  const environment = { ...sourceEnv };
  const [{ BUILTIN_RECIPE_DECOMPOSERS }, { BUILTIN_RECIPE_SNAPSHOTS }] = await Promise.all([
    import("./builtin/decomposers.ts"),
    import("./builtin/snapshots.ts"),
  ]);
  return {
    serviceFacts: serviceFacts(),
    decomposers: BUILTIN_RECIPE_DECOMPOSERS,
    recipeOptions: BUILTIN_RECIPE_SNAPSHOTS,
    redactor: redactor ?? createStandaloneRedactor("secrets", { sourceEnv: environment }),
  };
};
