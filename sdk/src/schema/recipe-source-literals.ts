import { Result } from "effect";
import { LANDOFILE_EXPRESSION_SCOPES, admitExpression } from "../expressions/admission.ts";
import type { ExpressionNode, ExpressionTemplate } from "../expressions/ast.ts";
import { expressionCauseText } from "../expressions/cause-text.ts";
import { evaluateExpressionEither } from "../expressions/evaluator.ts";
import { parseExpressionEither } from "../expressions/parser.ts";
import { expressionScopeMembers } from "../expressions/scopes.ts";
import {
  INVOCATION_SCOPES,
  commandShellAt,
  executableExpressionPath,
  servicePortExpression,
} from "../landofile/execution-sites.ts";
import type { LandofileSourceValue } from "./landofile-source.ts";
import type { RecipeSource } from "./recipe-source.ts";
import {
  type RecipeSourceCompileError,
  recipeOptionSuggestion,
  recipeSourceFailure,
} from "./recipe-source-error.ts";

/**
 * Admit an authored recipe config string at `path` when it reads only scopes the resulting Landofile
 * admits there: load and plan scopes everywhere, invocation scopes at executable tooling and event
 * positions, the self `service` fact where a service process may read it, and secrets only at
 * binding sites.
 */
const admitConfigExpression = (template: ExpressionTemplate, path: readonly (string | number)[]) => {
  const self = servicePortExpression(template, path);
  const bindingSite =
    (path[0] === "services" &&
      ((path[2] === "environment" && path.length === 4) ||
        (path[2] === "creds" && (path[3] === "password" || path[3] === "rootPassword")))) ||
    (path[0] === "tooling" && path.includes("env"));
  return admitExpression(template, {
    knownScopes: LANDOFILE_EXPRESSION_SCOPES,
    admittedScopes: [
      "app",
      "recipe",
      "env",
      "services",
      "proxy",
      ...(executableExpressionPath(path) ? INVOCATION_SCOPES : []),
      ...(self === "supported" || self === "route-fact" ? ["service"] : []),
      ...(bindingSite ? ["secrets"] : []),
    ],
    helpers: "pure",
    shellParameters: "reject",
    secretReferences: bindingSite ? "admit" : "reject",
  });
};

export const recipeConfigExpressionAdmitted = (
  template: ExpressionTemplate,
  path: readonly (string | number)[],
): boolean => admitConfigExpression(template, path)._tag === "Admitted";

export const validateSourceConfig = (
  source: RecipeSource,
  value: LandofileSourceValue,
  authoredPath: (path: readonly (string | number)[]) => readonly (string | number)[],
  path: readonly (string | number)[] = [],
): Result.Result<void, RecipeSourceCompileError> => {
  const fail = (message: string, suggestion?: string) =>
    Result.fail(recipeSourceFailure(source.id, "config-invalid", authoredPath(path), message, suggestion));
  if (typeof value === "string") {
    const parsed = parseExpressionEither(value, {
      filePath: `recipe:${source.id}`,
      bareShellParameters: "preserve",
    });
    if (Result.isFailure(parsed)) return fail(parsed.failure.message);
    const admission = admitConfigExpression(parsed.success, path);
    if (admission._tag === "Rejected") {
      const { message, suggestion } = expressionCauseText(admission.causes[0], {
        shell: commandShellAt(path),
      });
      return fail(message, suggestion);
    }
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
  } else if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      const result = validateSourceConfig(source, child, authoredPath, [
        ...path,
        Array.isArray(value) ? Number(key) : key,
      ]);
      if (Result.isFailure(result)) return result;
    }
  }
  return Result.succeed(undefined);
};

export const lowerSourceConfig = (
  recipeId: string,
  value: LandofileSourceValue,
): Result.Result<ExpressionNode, RecipeSourceCompileError> => {
  if (typeof value === "string" && value.startsWith("lando:authoring:base64:")) {
    const encoded = evaluateExpressionEither(
      { kind: "Call", callee: "b64encode", args: [{ kind: "Literal", value }] },
      {},
    );
    if (Result.isFailure(encoded) || typeof encoded.success !== "string")
      return Result.fail(
        recipeSourceFailure(
          recipeId,
          "config-invalid",
          ["config"],
          "Composed configuration literal could not be encoded.",
        ),
      );
    return Result.succeed({ kind: "Literal", value: `lando:authoring:base64:${encoded.success}` });
  }
  if (value === null || typeof value !== "object") return Result.succeed({ kind: "Literal", value });
  if (Array.isArray(value)) {
    const elements: ExpressionNode[] = [];
    for (const child of value) {
      const lowered = lowerSourceConfig(recipeId, child);
      if (Result.isFailure(lowered)) return lowered;
      elements.push(lowered.success);
    }
    return Result.succeed({ kind: "ArrayLiteral", elements });
  }
  const entries: { key: string; value: ExpressionNode }[] = [];
  for (const [key, child] of Object.entries(value)) {
    const lowered = lowerSourceConfig(recipeId, child);
    if (Result.isFailure(lowered)) return lowered;
    entries.push({ key, value: lowered.success });
  }
  return Result.succeed({ kind: "ObjectLiteral", entries });
};
