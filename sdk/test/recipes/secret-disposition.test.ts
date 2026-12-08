import { expect, test } from "bun:test";
import { Result } from "effect";
import {
  approvedSecretReferencesOnly,
  validateRecipeSecretPrompts,
} from "../../src/recipes/secret-disposition.ts";
import type { RecipeManifest, RecipePrompt } from "../../src/schema/recipe.ts";

const prompt: RecipePrompt = {
  name: "token",
  type: "secret",
  message: "Token",
  disposition: { kind: "secret-store", field: "services.app.token" },
};
const manifest = (prompts: ReadonlyArray<RecipePrompt>): RecipeManifest => ({
  id: "php",
  version: "1.0.0",
  title: "PHP",
  description: "PHP",
  prompts,
});

test.each([
  ["missing", manifest([{ name: "token", type: "secret", message: "Token" }])],
  ["multiple", manifest([prompt, prompt])],
  ["default-value", manifest([{ ...prompt, default: "never-output-this" }])],
] as const)("secret disposition reason %s", (reason, value) => {
  const result = validateRecipeSecretPrompts(value);
  expect(Result.isFailure(result) && result.failure.map((failure) => failure.reason)).toEqual([reason]);
});
test("reports every independent secret failure, once per prompt name", () => {
  // Given a prompt without a disposition, a duplicated prompt, an empty store field, and a valid prompt
  const value = manifest([
    { name: "missing", type: "secret", message: "Missing" },
    { ...prompt, name: "duplicated" },
    { ...prompt, name: "duplicated" },
    { ...prompt, name: "stored", disposition: { kind: "secret-store", field: " " } },
    prompt,
  ]);
  // When
  const result = validateRecipeSecretPrompts(value);
  // Then
  expect(
    Result.isFailure(result) && result.failure.map(({ promptName, reason }) => ({ promptName, reason })),
  ).toEqual([
    { promptName: "missing", reason: "missing" },
    { promptName: "duplicated", reason: "multiple" },
    { promptName: "stored", reason: "blank-field" },
  ]);
});
test("secret-store requires a non-empty field and accepts a named reference", () => {
  const invalid = validateRecipeSecretPrompts(
    manifest([{ ...prompt, disposition: { kind: "secret-store", field: "" } }]),
  );
  const valid = validateRecipeSecretPrompts(
    manifest([{ ...prompt, disposition: { kind: "secret-store", field: "services.app.token" } }]),
  );
  expect(Result.isFailure(invalid) && invalid.failure.map((failure) => failure.reason)).toEqual([
    "blank-field",
  ]);
  expect(Result.isSuccess(valid) && valid.success).toEqual([
    { promptName: "token", disposition: { kind: "secret-store", field: "services.app.token" } },
  ]);
});
test("approved references reject extra raw value fields", () => {
  const result = approvedSecretReferencesOnly({
    producer: {
      sourceKind: "bundled",
      packageName: "recipes",
      recipeId: "php",
      manifestVersion: "1.0.0",
      contentDigest: `sha256:${"a".repeat(64)}`,
    },
    options: {},
    secrets: {
      token: Object.assign(
        { disposition: "secret-store" as const, reference: "${secret:API_KEY}" },
        { value: "never-output-this" },
      ),
    },
  });
  expect(Result.isFailure(result) && result.failure.reason).toBe("invalid-secret-reference");
  expect(JSON.stringify(result)).not.toContain("never-output-this");
});
