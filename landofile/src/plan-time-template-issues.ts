import {
  type ExpressionCauseText,
  LANDOFILE_PLAN_TIME_SCOPES,
  admitExpression,
  containsExpressionOpener,
  expressionCauseText,
  expressionInterpolationsTouchOnlyScopes,
  expressionScopeRoots,
  landofileFragmentPolicy,
  parseExpressionEither,
} from "@lando/sdk/expressions";
import type { SchemaIssueLeaf } from "@lando/sdk/schema";
import { Result } from "effect";

const parseTemplate = (site: unknown) =>
  typeof site === "string" && containsExpressionOpener(site)
    ? parseExpressionEither(site, { filePath: "<landofile>", bareShellParameters: "preserve" })
    : undefined;

/** Why a template that reads plan-time scopes fails a check that runs before planning resolves it. */
export const planTimeTemplateSuggestion = (site: unknown): string | undefined => {
  const parsed = parseTemplate(site);
  return parsed !== undefined &&
    Result.isSuccess(parsed) &&
    !expressionInterpolationsTouchOnlyScopes(parsed.success, ["recipe", "env"])
    ? "This value uses plan-time scopes, which resolve to text after validation. Use a literal or a recipe/env expression here."
    : undefined;
};

/**
 * Loading defers a template that reads plan-time scopes and leaves its text in place, so the
 * effective decode finds text at a field that refuses it. Name the expression cause the fragment
 * decode reports for that template instead of the field's expected kind.
 */
export const deferredTemplateCause = (
  leaf: SchemaIssueLeaf,
  site: unknown,
): ExpressionCauseText | undefined => {
  if (leaf.kind !== "type" || leaf.suggestion !== undefined) return undefined;
  const parsed = parseTemplate(site);
  if (parsed === undefined || Result.isFailure(parsed)) return undefined;
  const scopes = expressionScopeRoots(parsed.success);
  if (!LANDOFILE_PLAN_TIME_SCOPES.some((scope) => scopes.has(scope))) return undefined;
  const admission = admitExpression(parsed.success, landofileFragmentPolicy("not-text"));
  return admission._tag === "Rejected" ? expressionCauseText(admission.causes[0]) : undefined;
};
