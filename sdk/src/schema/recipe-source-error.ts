import type { SchemaIssue } from "effect";
import { Schema } from "effect";
import type { RecipeSource } from "./recipe-source.ts";
import { suggestionForUnknownKey, validationIssuesFromSchemaIssue } from "./validation-issue.ts";
import { ValidationIssue } from "./validation-issue-schema.ts";

// ==== Pure compilation diagnostics contain coordinates, never input values
export class RecipeSourceCompileError extends Schema.TaggedError<RecipeSourceCompileError>()(
  "RecipeSourceCompileError",
  {
    recipeId: Schema.String,
    issues: Schema.NonEmptyArray(ValidationIssue),
    reason: Schema.Literals([
      "source-invalid",
      "config-invalid",
      "condition-invalid",
      "option-default",
      "option-descriptor",
      "secret-invalid",
      "asset-invalid",
      "variant-budget",
      "template-invalid",
    ]),
    message: Schema.String,
    remediation: Schema.String,
  },
) {}

export const recipeSourceFailure = (
  recipeId: string,
  reason: RecipeSourceCompileError["reason"],
  path: readonly (string | number)[],
  message: string,
  [first, ...rest]: readonly ValidationIssue[] = [],
) =>
  new RecipeSourceCompileError({
    recipeId,
    reason,
    issues: [first ?? { path, message }, ...rest],
    message,
    remediation:
      "Correct the indicated source declaration using supported typed options, authored config and pure conditions.",
  });

export const recipeSchemaFailure = (
  recipeId: string,
  reason: RecipeSourceCompileError["reason"],
  issue: SchemaIssue.Issue,
  input: unknown,
  authoredPath: (path: readonly (string | number)[]) => readonly (string | number)[],
  message: string,
) =>
  recipeSourceFailure(
    recipeId,
    reason,
    authoredPath([]),
    message,
    validationIssuesFromSchemaIssue(issue, { input }).map((entry) => ({
      ...entry,
      path: authoredPath(entry.path),
    })),
  );

export const recipeOptionSuggestion = (source: RecipeSource, name: string) =>
  suggestionForUnknownKey(
    name,
    Object.entries(source.options ?? {}).flatMap(([key, option]) =>
      option.type !== undefined && option.type.kind !== "secret" ? [key] : [],
    ),
  );
