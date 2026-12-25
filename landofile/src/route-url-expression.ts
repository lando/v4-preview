import { LandofileValidationError } from "@lando/sdk/errors";
import type { ExpressionTemplate } from "@lando/sdk/expressions";
import { routeReadRefusal } from "@lando/sdk/landofile/execution-sites";
import { ConfigLintRule } from "@lando/sdk/schema";

/** Load admission for public service URL reads at one authored value site. */
export const routeUrlSiteError = (
  template: ExpressionTemplate,
  source: NonNullable<LandofileValidationError["issues"]>[number]["source"],
): LandofileValidationError | undefined => {
  if (source === undefined || !("file" in source) || source.layer === "recipe") return undefined;
  const refusal = routeReadRefusal(template, source.path);
  if (refusal === undefined) return undefined;
  const { message, suggestion } = refusal;
  return new LandofileValidationError({
    file: source.file,
    message,
    remediation: suggestion,
    issues: [{ path: source.path, message, rule: ConfigLintRule.UnsupportedExpression, suggestion, source }],
  });
};
