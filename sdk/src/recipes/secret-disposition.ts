import { Result, Schema } from "effect";
import {
  RecipeDecomposeError,
  RecipeSecretDispositionError,
  RecipeSecretSinkError,
} from "../errors/recipe.ts";
import { ConfigTranslateSecretReference } from "../schema/config-translate.ts";
import type { RecipeManifest, RecipePrompt, RecipeSecretDisposition } from "../schema/recipe.ts";
import type { RecipeDecomposeInput } from "../schema/recipe-decompose.ts";

type InitBinding = { readonly kind: "stdin" } | { readonly kind: "secretEnv"; readonly name: string };

const collectInitBindings = (manifest: RecipeManifest, promptName: string): InitBinding[] => {
  const bindings: InitBinding[] = [];
  for (const action of manifest.postInit ?? []) {
    switch (action.type) {
      case "gitInit":
      case "message":
        break;
      case "command":
      case "bun":
        if (action.stdin?.prompt === promptName) bindings.push({ kind: "stdin" });
        if (action.secretEnv !== undefined) {
          for (const [name, bound] of Object.entries(action.secretEnv)) {
            if (bound === promptName) bindings.push({ kind: "secretEnv", name });
          }
        }
        break;
      default:
        action satisfies never;
    }
  }
  return bindings;
};

const matchesDeclaredSink = (binding: InitBinding, disposition: RecipeSecretDisposition): boolean => {
  if (disposition.kind !== "init-only") return false;
  return disposition.sink.kind === "stdin"
    ? binding.kind === "stdin"
    : binding.kind === "secretEnv" && binding.name === disposition.sink.name;
};

/**
 * Validate every secret prompt's unique disposition and declared post-init sink.
 * Duplicate secret prompt names are multiple dispositions, defaults are forbidden,
 * and init-only bindings must resolve to exactly one action. Every independent
 * failure is reported: each undeclared action binding name once, and each prompt
 * name's first failing check once. No answers enter this function or its
 * diagnostics; it works exclusively with manifest structure.
 */
export const validateRecipeSecretPrompts = (
  manifest: RecipeManifest,
): Result.Result<
  ReadonlyArray<{ readonly promptName: string; readonly disposition: RecipeSecretDisposition }>,
  readonly [RecipeSecretDispositionError, ...RecipeSecretDispositionError[]]
> => {
  const prompts = (manifest.prompts ?? []).filter((prompt) => prompt.type === "secret");
  const failures = new Map<string, RecipeSecretDispositionError>();
  for (const action of manifest.postInit ?? []) {
    switch (action.type) {
      case "gitInit":
      case "message":
        break;
      case "command":
      case "bun":
        for (const name of [
          ...(action.stdin === undefined ? [] : [action.stdin.prompt]),
          ...Object.values(action.secretEnv ?? {}),
        ]) {
          if (failures.has(name) || prompts.some((prompt) => prompt.name === name)) continue;
          failures.set(
            name,
            new RecipeSecretDispositionError({
              recipeId: manifest.id,
              promptName: name,
              reason: "sink-unresolved",
              message: "Secret action binding must name a declared secret option.",
              remediation:
                "Bind each secret action sink to a declared secret option with a matching disposition.",
            }),
          );
        }
        break;
      default:
        action satisfies never;
    }
  }
  type Checked =
    | { readonly reason: RecipeSecretDispositionError["reason"] }
    | { readonly disposition: RecipeSecretDisposition };
  const check = (prompt: RecipePrompt): Checked => {
    if (prompt.disposition === undefined) return { reason: "missing" };
    if (prompts.filter((candidate) => candidate.name === prompt.name).length > 1)
      return { reason: "multiple" };
    if (Object.hasOwn(prompt, "default")) return { reason: "default-value" };
    const disposition = prompt.disposition;
    const bindings = collectInitBindings(manifest, prompt.name);
    switch (disposition.kind) {
      case "secret-store":
        if (disposition.field.trim().length === 0) return { reason: "sink-unresolved" };
        return bindings.length > 0 ? { reason: "multiple" } : { disposition };
      case "init-only": {
        const matching = bindings.filter((binding) => matchesDeclaredSink(binding, disposition));
        if (matching.length === 0) return { reason: "sink-unresolved" };
        if (matching.length > 1) return { reason: "sink-ambiguous" };
        return bindings.length !== matching.length ? { reason: "multiple" } : { disposition };
      }
      default:
        return disposition satisfies never;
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
            "Declare one disposition without a default and bind init-only secrets to exactly one matching action.",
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
        message: "Recipe secrets must contain only approved references or named sinks.",
        remediation:
          "Resolve raw secret answers to approved references or init-only sinks before decomposition.",
      }),
    );
  return Result.succeed({ ...input, secrets: secrets.success });
};

/**
 * Build a sink error solely from structural coordinates, never a payload, cause,
 * or caller-authored diagnostic. Explicit field selection also drops runtime
 * extra properties that a structurally assignable object might carry.
 */
export const secretSinkFailure = (params: {
  readonly recipeId: string;
  readonly promptName: string;
  readonly sink: "postInit.stdin" | "postInit.secretEnv";
  readonly sinkName?: string;
  readonly stage: "deliver" | "consume";
}): RecipeSecretSinkError =>
  new RecipeSecretSinkError({
    recipeId: params.recipeId,
    promptName: params.promptName,
    sink: params.sink,
    stage: params.stage,
    ...(params.sinkName === undefined ? {} : { sinkName: params.sinkName }),
    message: `Recipe secret sink failed during ${params.stage} (${params.sink}).`,
    remediation:
      "Check the named post-init action and its secret binding, then retry initialization without logging the secret.",
  });
