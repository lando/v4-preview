import {
  type ExpressionAdmissionPolicy,
  LANDOFILE_EXPRESSION_SCOPES,
  LANDOFILE_VALUE_SCOPES,
} from "../expressions/admission.ts";
import type { ExpressionTemplate } from "../expressions/ast.ts";
import { expressionScopeMembers } from "../expressions/scopes.ts";
import {
  INVOCATION_SCOPES,
  executableExpressionPath,
  loweredSecretRefusal,
  servicePortExpression,
} from "../landofile/execution-sites.ts";
import {
  eligibleBindingPath,
  secretCommandBinding,
  secretReferenceSite,
} from "../landofile/secret-binding-sites.ts";
import { formatValidationIssuePath } from "../schema/validation-issue-path.ts";

const secretSite = (template: ExpressionTemplate, path: readonly (string | number)[]) => {
  if (template.segments.some((segment) => segment.kind === "SecretRefSegment"))
    return secretReferenceSite(path);
  return eligibleBindingPath(path) ? "binding" : undefined;
};

/**
 * What an authored recipe config string at Landofile `path` may read, for both source compilation
 * and snapshot rendering: load and plan scopes everywhere, invocation scopes at executable tooling
 * and event positions, the self `service` fact where a service process may read it, and secrets
 * where the generated Landofile admits them. A lowered command site reads `secrets` only beside a
 * direct reference, as loading requires.
 */
export const recipeConfigExpressionPolicy = (
  template: ExpressionTemplate,
  path: readonly (string | number)[],
): ExpressionAdmissionPolicy => {
  const self = servicePortExpression(template, path);
  const site = secretSite(template, path);
  return {
    knownScopes: LANDOFILE_EXPRESSION_SCOPES,
    admittedScopes: [
      ...LANDOFILE_VALUE_SCOPES,
      ...(executableExpressionPath(path) ? INVOCATION_SCOPES : []),
      ...(self === "supported" || self === "route-fact" ? ["service"] : []),
      ...(site !== undefined && expressionScopeMembers(template, "secrets").analyzable ? ["secrets"] : []),
    ],
    helpers: "pure",
    shellParameters: "reject",
    secretReferences: site === undefined ? "reject" : "admit",
  };
};

export const recipeSecretContextRefusal = (
  template: ExpressionTemplate,
  path: readonly (string | number)[],
): { readonly message: string; readonly suggestion: string } | undefined => {
  if (!template.segments.some((segment) => segment.kind === "SecretRefSegment")) return undefined;
  const command = secretCommandBinding(path);
  const context = command === undefined ? undefined : loweredSecretRefusal(template);
  if (command === undefined || context === undefined) return undefined;
  const env = formatValidationIssuePath(command.env);
  return {
    message: `Secret references are not supported in ${context}.`,
    suggestion: `Move the reference into an ordinary command word or quoted string, or ${command.objectForm ? "use the object form, " : ""}set ${env}.<NAME> to the reference and read "$NAME" in the command.`,
  };
};
