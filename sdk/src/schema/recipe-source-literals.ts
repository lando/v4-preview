import { Result } from "effect";
import { admitExpression } from "../expressions/admission.ts";
import type { ExpressionNode } from "../expressions/ast.ts";
import { expressionCauseText } from "../expressions/cause-text.ts";
import { evaluateExpressionEither } from "../expressions/evaluator.ts";
import { parseLandofileValueEither } from "../expressions/parser.ts";
import { expressionScopeMembers } from "../expressions/scopes.ts";
import { commandShellAt } from "../landofile/execution-sites.ts";
import { inertLandofilePath } from "../landofile/inert-paths.ts";
import {
  keyExpressionRefusal,
  keyValueEntryHasExpression,
  keyValueEntryText,
} from "../landofile/key-value-entries.ts";
import {
  recipeConfigExpressionPolicy,
  recipeSecretContextRefusal,
} from "../recipes/config-expression-policy.ts";
import type { LandofileSourceValue } from "./landofile-source.ts";
import type { RecipeSource } from "./recipe-source.ts";
import { type RecipeCompileIssue, recipeIssue, recipeOptionSuggestion } from "./recipe-source-error.ts";

/** Every expression site in one materialized layer, each checked on its own. */
export const validateSourceConfig = (
  source: RecipeSource,
  value: LandofileSourceValue,
  authoredPath: (path: readonly (string | number)[]) => readonly (string | number)[],
  path: readonly (string | number)[] = [],
): readonly RecipeCompileIssue[] => {
  if (inertLandofilePath(path)) return [];
  if (value !== null && typeof value === "object")
    return Object.entries(value).flatMap(([key, child]) =>
      validateSourceConfig(source, child, authoredPath, [...path, Array.isArray(value) ? Number(key) : key]),
    );
  if (typeof value !== "string") return [];
  const fail = (message: string, suggestion?: string) => [
    recipeIssue("config-invalid", authoredPath(path), message, suggestion),
  ];
  const filePath = `recipe:${source.id}`;
  if (keyValueEntryHasExpression(value, path, filePath)) {
    const refusal = keyExpressionRefusal(path);
    return fail(refusal.message, refusal.suggestion);
  }
  const parsed = parseLandofileValueEither(keyValueEntryText(value, path), { filePath });
  if (Result.isFailure(parsed)) return fail(parsed.failure.message);
  const admission = admitExpression(parsed.success, recipeConfigExpressionPolicy(parsed.success, path));
  if (admission._tag === "Rejected") {
    const { message, suggestion } = expressionCauseText(admission.causes[0], {
      shell: commandShellAt(path),
    });
    return fail(message, suggestion);
  }
  const context = recipeSecretContextRefusal(parsed.success, path);
  if (context !== undefined) return fail(context.message, context.suggestion);
  const references = expressionScopeMembers(parsed.success, "recipe");
  if (!references.analyzable) return fail("Recipe options must be selected by static name.");
  for (const name of references.members) {
    if (name === "name") continue;
    const option = source.options?.[name];
    if (!Object.hasOwn(source.options ?? {}, name) || option?.type === undefined)
      return fail(
        `Expression reads undeclared recipe option '${name}'.`,
        recipeOptionSuggestion(source, name),
      );
    if (option.type.kind === "secret") return fail(`Expression reads secret recipe option '${name}'.`);
  }
  return [];
};

export const lowerSourceConfig = (
  value: LandofileSourceValue,
): Result.Result<ExpressionNode, RecipeCompileIssue> => {
  if (typeof value === "string" && value.startsWith("lando:authoring:base64:")) {
    const encoded = evaluateExpressionEither(
      { kind: "Call", callee: "b64encode", args: [{ kind: "Literal", value }] },
      {},
    );
    if (Result.isFailure(encoded) || typeof encoded.success !== "string")
      return Result.fail(
        recipeIssue("config-invalid", ["config"], "Composed configuration literal could not be encoded."),
      );
    return Result.succeed({ kind: "Literal", value: `lando:authoring:base64:${encoded.success}` });
  }
  if (value === null || typeof value !== "object") return Result.succeed({ kind: "Literal", value });
  if (Array.isArray(value)) {
    const elements: ExpressionNode[] = [];
    for (const child of value) {
      const lowered = lowerSourceConfig(child);
      if (Result.isFailure(lowered)) return lowered;
      elements.push(lowered.success);
    }
    return Result.succeed({ kind: "ArrayLiteral", elements });
  }
  const entries: { key: string; value: ExpressionNode }[] = [];
  for (const [key, child] of Object.entries(value)) {
    const lowered = lowerSourceConfig(child);
    if (Result.isFailure(lowered)) return lowered;
    entries.push({ key, value: lowered.success });
  }
  return Result.succeed({ kind: "ObjectLiteral", entries });
};
