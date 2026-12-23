import { expect, test } from "bun:test";
import * as recipes from "../../src/recipes/index.ts";

test("recipes exports every public helper", () => {
  expect(Object.keys(recipes).sort()).toEqual(
    [
      "RecipeSourceCompileError",
      "compileRecipeSource",
      "SNAPSHOT_HELPER_ALLOWLIST",
      "SNAPSHOT_RENDER_BUDGET",
      "approvedSecretReferencesOnly",
      "canonicalJson",
      "classifyHunk",
      "computeRecipeContentDigest",
      "collectSnapshotTemplateViolations",
      "deriveHunkId",
      "deriveRecipeProducer",
      "fullRecipeMigratability",
      "generatedRecipeConfig",
      "isBareRecipeReference",
      "mergeRecipeLayers",
      "optionValueMatchesDescriptor",
      "recipeContentDigestProjection",
      "recipeFamilyKey",
      "recipeMigratability",
      "recipeVersionedKey",
      "renderCompiledRecipeSnapshot",
      "renderRecipeSnapshot",
      "sameRecipeFamily",
      "sameRecipeVersion",
      "selectMigrationPath",
      "selectRecipeVariants",
      "validateLandofileRecipeProvenance",
      "validateMigrationChain",
      "validateOptionValues",
      "validateRecipeSecretPrompts",
      "validateSnapshotTemplate",
    ].sort(),
  );
});
test("full migratability validates migration history", () => {
  const identity = {
    sourceKind: "bundled",
    packageName: "recipes",
    recipeId: "php",
    manifestVersion: "1.0.0",
    contentDigest: `sha256:${"a".repeat(64)}`,
  } as const;
  const snapshot = {
    identity,
    optionTypes: {},
    defaults: {},
    assets: [],
    template: { expression: { kind: "Literal", value: "ok" } },
  } as const;
  expect(
    recipes.fullRecipeMigratability(
      {
        id: "php",
        version: "1.0.0",
        title: "PHP",
        description: "PHP",
        snapshot,
        migrations: [
          { from: identity, to: identity, fromSnapshot: snapshot, toSnapshot: snapshot, hunks: [] },
        ],
      },
      "bundled",
    ),
  ).toMatchObject({ status: "nonmigratable", reason: "reverse" });
});
