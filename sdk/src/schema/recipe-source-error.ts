import type { SchemaIssue } from "effect";
import { Schema } from "effect";
import type { RecipeSource } from "./recipe-source.ts";
import { suggestionForUnknownKey, validationIssuesFromSchemaIssue } from "./validation-issue.ts";
import { ValidationIssue, type ValidationIssuePath } from "./validation-issue-schema.ts";

const RECIPE_COMPILE_REASONS = [
  "source-invalid",
  "config-invalid",
  "condition-invalid",
  "option-default",
  "option-descriptor",
  "secret-invalid",
  "asset-invalid",
  "template-invalid",
] as const;

// ==== Pure compilation diagnostics contain coordinates, never input values
export class RecipeSourceCompileError extends Schema.TaggedError<RecipeSourceCompileError>()(
  "RecipeSourceCompileError",
  {
    recipeId: Schema.String,
    issues: Schema.NonEmptyArray(ValidationIssue).annotate({
      description:
        "Every independent failure, in authored declaration order. Each reason is the schema producer's when it set one, otherwise the compile check's.",
    }),
    reason: Schema.Literals([...RECIPE_COMPILE_REASONS, "multiple"]).annotate({
      description: "The compile check every issue failed, or multiple when they failed different checks.",
    }),
    message: Schema.String,
    remediation: Schema.String,
  },
) {}

type RecipeCompileReason = (typeof RECIPE_COMPILE_REASONS)[number];
/**
 * One compile finding. `compileReason` names the check that produced it and decides the error's
 * own reason; the issue's `reason` keeps a schema producer's reason and falls back to that check.
 */
export type RecipeCompileIssue = ValidationIssue & { readonly compileReason: RecipeCompileReason };
export type RecipeCompileIssues = readonly [RecipeCompileIssue, ...RecipeCompileIssue[]];

/** The collected issues of one or more checks, or undefined when they all passed. */
export const collectedIssues = (issues: readonly RecipeCompileIssue[]): RecipeCompileIssues | undefined => {
  const [first, ...rest] = issues;
  return first === undefined ? undefined : [first, ...rest];
};

export const recipeIssue = (
  reason: RecipeCompileReason,
  path: ValidationIssuePath,
  message: string,
  suggestion?: string,
): RecipeCompileIssue => ({
  compileReason: reason,
  reason,
  path,
  message,
  ...(suggestion === undefined ? {} : { suggestion }),
});

export const recipeSchemaIssues = (
  reason: RecipeCompileReason,
  issue: SchemaIssue.Issue,
  input: unknown,
  authoredPath: (path: ValidationIssuePath) => ValidationIssuePath,
  fallback: string,
): RecipeCompileIssues => {
  const [first, ...rest] = validationIssuesFromSchemaIssue(issue, {
    input,
    // Only a recipe's config is a Landofile; its own top-level version is required.
    renamedKeys: reason === "source-invalid" ? "none" : "landofile",
  }).map(
    (entry): RecipeCompileIssue => ({
      ...entry,
      compileReason: reason,
      reason: entry.reason ?? reason,
      path: authoredPath(entry.path),
    }),
  );
  return first === undefined ? [recipeIssue(reason, authoredPath([]), fallback)] : [first, ...rest];
};

const SECTION_ORDER = ["options", "config", "variants", "configLayers", "files", "messages", "context"];

const compareSegments = (left: string | number | undefined, right: string | number | undefined) => {
  if (left === right) return 0;
  if (left === undefined) return -1;
  if (right === undefined) return 1;
  if (typeof left !== typeof right) return typeof left === "number" ? -1 : 1;
  return left < right ? -1 : 1;
};

/** Order issues by authored declaration, then by path within it; equal paths keep check order. */
const authoredOrder = (
  source: RecipeSource | undefined,
  issues: RecipeCompileIssues,
): RecipeCompileIssues => {
  const options = Object.keys(source?.options ?? {});
  const section = ({ path: [key] }: RecipeCompileIssue) => SECTION_ORDER.indexOf(String(key));
  const entry = ({ path: [key, member] }: RecipeCompileIssue) =>
    key === "options" ? options.indexOf(String(member)) : typeof member === "number" ? member : -1;
  const compare = (left: RecipeCompileIssue, right: RecipeCompileIssue): number => {
    if (section(left) !== section(right)) return section(left) - section(right);
    if (entry(left) !== entry(right)) return entry(left) - entry(right);
    for (let index = 1; index < Math.max(left.path.length, right.path.length); index++) {
      const order = compareSegments(left.path[index], right.path[index]);
      if (order !== 0) return order;
    }
    return 0;
  };
  return collectedIssues([...issues].sort(compare)) ?? issues;
};

export const recipeCompileError = (source: RecipeSource | undefined, collected: RecipeCompileIssues) => {
  const [first, ...rest] = authoredOrder(source, collected);
  const published = ({ compileReason: _compileReason, ...issue }: RecipeCompileIssue): ValidationIssue =>
    issue;
  return new RecipeSourceCompileError({
    recipeId: source?.id ?? "",
    reason: rest.every(({ compileReason }) => compileReason === first.compileReason)
      ? first.compileReason
      : "multiple",
    issues: [published(first), ...rest.map(published)],
    message: rest.length === 0 ? first.message : `Recipe source is invalid (${rest.length + 1} issues).`,
    remediation:
      "Correct the indicated source declarations using supported typed options, authored config and pure conditions.",
  });
};

export const recipeOptionSuggestion = (source: RecipeSource, name: string) =>
  suggestionForUnknownKey(
    name,
    Object.entries(source.options ?? {}).flatMap(([key, option]) =>
      option.type !== undefined && option.type.kind !== "secret" ? [key] : [],
    ),
  );
