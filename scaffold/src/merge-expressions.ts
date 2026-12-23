import type { TemplateMerge, ValidationIssuePath } from "@lando/sdk/schema";

/**
 * A merge writes into someone else's file, where `${NAME}` is ordinary text. Escape it outside `{{ }}`
 * so the expression language leaves it alone.
 */
export const mergeExpression = (text: string): string =>
  text.replace(/\{\{\{\{|\{\{[\s\S]*?\}\}|\$\{(?!\{)/gu, (match) => (match === "${" ? "$${" : match));

interface MergeExpression {
  readonly at: ValidationIssuePath;
  readonly expression: string;
}

function* valueExpressions(value: unknown, at: ValidationIssuePath): Generator<MergeExpression> {
  if (typeof value === "string") {
    if (value.includes("{{")) yield { at, expression: mergeExpression(value) };
  } else if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) yield* valueExpressions(item, [...at, index]);
  } else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      yield* valueExpressions(key, [...at, key]);
      yield* valueExpressions(item, [...at, key]);
    }
  }
}

/** Every expression in what a merge adds, with its location inside the merge. */
export const mergeExpressions = (merge: TemplateMerge): Generator<MergeExpression> =>
  merge.format === "text" ? valueExpressions(merge.block, ["block"]) : valueExpressions(merge.set, ["set"]);
