import { Result, Schema } from "effect";
import { RecipeDecomposeError, RecipeSecretDispositionError } from "../errors/recipe.ts";
import { ConfigTranslateSecretReference } from "../schema/config-translate.ts";
import type { RecipeManifest, RecipePrompt, RecipeSecretDisposition } from "../schema/recipe.ts";
import type { RecipeDecomposeInput } from "../schema/recipe-decompose.ts";

/**
 * Validate secret references. Recipe sources have no executable secret sinks.
 * Every independent failure is reported: each prompt name's first failing check
 * once. No answers enter this function or its diagnostics; it works exclusively
 * with manifest structure.
 */
export const validateRecipeSecretPrompts = (
  manifest: RecipeManifest,
): Result.Result<
  ReadonlyArray<{ readonly promptName: string; readonly disposition: RecipeSecretDisposition }>,
  readonly [RecipeSecretDispositionError, ...RecipeSecretDispositionError[]]
> => {
  const prompts = (manifest.prompts ?? []).filter((prompt) => prompt.type === "secret");
  const failures = new Map<string, RecipeSecretDispositionError>();
  type Checked =
    | { readonly reason: RecipeSecretDispositionError["reason"] }
    | { readonly disposition: RecipeSecretDisposition };
  const check = (prompt: RecipePrompt): Checked => {
    if (prompt.disposition === undefined) return { reason: "missing" };
    if (prompts.filter((candidate) => candidate.name === prompt.name).length > 1)
      return { reason: "multiple" };
    if (Object.hasOwn(prompt, "default")) return { reason: "default-value" };
    const disposition = prompt.disposition;
    switch (disposition.kind) {
      case "secret-store":
        return disposition.field.trim().length === 0 ? { reason: "sink-unresolved" } : { disposition };
      default:
        return disposition.kind satisfies never;
    }
  };
  const result: { promptName: string; disposition: RecipeSecretDisposition }[] = [];
  for (const prompt of prompts) {
    if (failures.has(prompt.name)) continue;
    const checked = check(prompt);
    if ("disposition" in checked) result.push({ promptName: prompt.name, disposition: checked.disposition });
    else
      failures.set(
        prompt.name,
        new RecipeSecretDispositionError({
          recipeId: manifest.id,
          promptName: prompt.name,
          reason: checked.reason,
          message: `Invalid secret prompt disposition (${checked.reason}).`,
          remediation:
            "Use a secret-store reference without a default. Runtime secret sinks belong to templates.",
        }),
      );
  }
  const [first, ...rest] = failures.values();
  return first === undefined ? Result.succeed(result) : Result.fail([first, ...rest]);
};

/**
 * Re-decode only approved reference/sink envelopes at the decomposer boundary.
 * Unknown fields are rejected rather than stripped so raw bytes cannot hitchhike
 * alongside an approved discriminator. Parse errors are never echoed to callers.
 */
export const approvedSecretReferencesOnly = (
  input: RecipeDecomposeInput,
): Result.Result<RecipeDecomposeInput, RecipeDecomposeError> => {
  const secrets = Schema.decodeUnknownResult(Schema.Record(Schema.String, ConfigTranslateSecretReference))(
    input.secrets,
    { onExcessProperty: "error" },
  );
  if (Result.isFailure(secrets))
    return Result.fail(
      new RecipeDecomposeError({
        recipeId: input.producer.recipeId,
        reason: "invalid-secret-reference",
        path: "secrets",
        message: "Recipe secrets must contain only approved stored-secret references.",
        remediation: "Resolve secret answers to approved stored-secret references before decomposition.",
      }),
    );
  return Result.succeed({ ...input, secrets: secrets.success });
};
