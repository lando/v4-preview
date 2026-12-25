import { Result, Schema } from "effect";
import type { ExpressionNode } from "../expressions/ast.ts";
import { evaluateExpressionEither } from "../expressions/evaluator.ts";
import { includeEntryPath } from "../landofile/execution-site-paths.ts";
import { inertLandofilePath } from "../landofile/inert-paths.ts";
import { isPlainRecord } from "../landofile/record.ts";
import { recipeConfigValue, recipeOptionReadRefusal, unreadIncludePayload } from "../recipes/config-value.ts";
import { LandofileSourceValue } from "./landofile-source.ts";
import type { RecipeSource } from "./recipe-source.ts";
import { type RecipeCompileIssue, recipeIssue } from "./recipe-source-error.ts";

type Path = readonly (string | number)[];
type IssueAt = (value: string, path: Path, unreadPayload: boolean) => readonly RecipeCompileIssue[];

/** Every string under `value`, with whether it sits in an include payload whose reading is not settled here. */
const walk = (
  value: LandofileSourceValue,
  path: Path,
  unreadPayload: boolean,
  check: IssueAt,
): readonly RecipeCompileIssue[] => {
  if (inertLandofilePath(path)) return [];
  if (value === null || typeof value !== "object")
    return typeof value === "string" ? check(value, path, unreadPayload) : [];
  const entry = includeEntryPath(path);
  return Object.entries(value).flatMap(([key, child]) =>
    walk(
      child,
      [...path, Array.isArray(value) ? Number(key) : key],
      unreadPayload || (entry && key !== "when"),
      check,
    ),
  );
};

/**
 * Every expression site in one materialized layer, each checked on its own. A layer cannot tell
 * whether the composed include entry will be read, so include payloads get every recipe restriction
 * here and their read-dependent site checks in {@link validateReadIncludePayloads}.
 */
export const validateSourceConfig = (
  source: RecipeSource,
  document: LandofileSourceValue,
  authoredPath: (path: Path) => Path,
): readonly RecipeCompileIssue[] =>
  walk(document, [], false, (value, path, unreadPayload) =>
    validateValue(source, value, path, { document, authoredPath, unreadPayload }),
  );

/** The read-dependent site checks for the include payloads one composed branch reads. */
export const validateReadIncludePayloads = (
  source: RecipeSource,
  composed: LandofileSourceValue,
  authoredPath: (path: Path) => Path,
): readonly RecipeCompileIssue[] => {
  if (!isPlainRecord(composed)) return [];
  const entries: readonly (readonly [Path, unknown])[] = [
    ...(Array.isArray(composed.includes)
      ? composed.includes.map((entry, index): readonly [Path, unknown] => [["includes", index], entry])
      : []),
    ...(isPlainRecord(composed.toolingIncludes)
      ? Object.entries(composed.toolingIncludes).map(([name, entry]): readonly [Path, unknown] => [
          ["toolingIncludes", name],
          entry,
        ])
      : []),
  ];
  return entries.flatMap(([path, entry]) =>
    isPlainRecord(entry) && !unreadIncludePayload(path, entry)
      ? Object.entries(entry).flatMap(([key, child]) =>
          key === "when" || !Schema.is(LandofileSourceValue)(child)
            ? []
            : walk(child, [...path, key], false, (value, at) =>
                validateValue(source, value, at, { document: composed, authoredPath, unreadPayload: false }),
              ),
        )
      : [],
  );
};

const validateValue = (
  source: RecipeSource,
  value: string,
  path: readonly (string | number)[],
  layer: {
    readonly document: LandofileSourceValue;
    readonly authoredPath: (path: Path) => Path;
    readonly unreadPayload: boolean;
  },
): readonly RecipeCompileIssue[] => {
  const fail = (message: string, suggestion?: string) => [
    recipeIssue("config-invalid", layer.authoredPath(path), message, suggestion),
  ];
  const decision = recipeConfigValue(value, path, {
    id: source.id,
    document: layer.document,
    unreadPayload: layer.unreadPayload,
  });
  switch (decision._tag) {
    case "Literal":
      return [];
    case "Refused":
      return fail(decision.refusal.message, decision.refusal.suggestion);
    case "Admitted":
      break;
    default:
      return decision satisfies never;
  }
  const options = recipeOptionReadRefusal(
    decision.template,
    Object.fromEntries(Object.entries(source.options ?? {}).map(([name, option]) => [name, option.type])),
  );
  if (options !== undefined) return fail(options.message, options.suggestion);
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
