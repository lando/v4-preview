import { describe, expect, test } from "bun:test";

import {
  RecipeDecomposeError,
  RecipeMigrationChainError,
  RecipeProvenanceError,
  RecipeSecretDispositionError,
  RecipeSnapshotError,
} from "@lando/sdk/errors";
import { Result, Schema } from "effect";

describe("recipe provenance errors", () => {
  test("every new recipe error exposes a machine tag and remediation", () => {
    const errors = [
      [
        "RecipeDecomposeError",
        new RecipeDecomposeError({
          message: "Recipe is missing.",
          remediation: "Install the recipe.",
          recipeId: "example",
          reason: "missing-recipe",
        }),
      ],
      [
        "RecipeProvenanceError",
        new RecipeProvenanceError({
          message: "Recipe provenance is malformed.",
          remediation: "Regenerate recipe provenance.",
          reason: "malformed",
        }),
      ],
      [
        "RecipeSnapshotError",
        new RecipeSnapshotError({
          message: "Recipe snapshot is missing.",
          remediation: "Restore the recipe snapshot.",
          recipeId: "example",
          reason: "missing-snapshot",
        }),
      ],
      [
        "RecipeMigrationChainError",
        new RecipeMigrationChainError({
          message: "Migration chain has a gap.",
          remediation: "Supply the missing migration.",
          family: "example",
          reason: "gap",
        }),
      ],
      [
        "RecipeSecretDispositionError",
        new RecipeSecretDispositionError({
          message: "Secret disposition is missing.",
          remediation: "Declare one secret disposition.",
          recipeId: "example",
          promptName: "token",
          reason: "missing",
        }),
      ],
    ] as const;

    for (const [tag, error] of errors) {
      expect(error._tag).toBe(tag);
      expect(typeof error.remediation).toBe("string");
      expect(error.remediation.length).toBeGreaterThan(0);
    }
  });

  test("closed reason literals reject an unknown reason", () => {
    const decompose = Schema.decodeUnknownResult(RecipeDecomposeError)({
      _tag: "RecipeDecomposeError",
      message: "Invalid decomposition.",
      remediation: "Check the recipe options.",
      recipeId: "example",
      reason: "unknown-reason",
    });
    const provenance = Schema.decodeUnknownResult(RecipeProvenanceError)({
      _tag: "RecipeProvenanceError",
      message: "Invalid provenance.",
      remediation: "Regenerate recipe provenance.",
      reason: "unknown-reason",
    });

    expect(Result.isFailure(decompose)).toBe(true);
    expect(Result.isFailure(provenance)).toBe(true);
  });
});
