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
import { eligibleBindingPath, secretReferenceSite } from "../landofile/secret-binding-sites.ts";
import { secretCommandAdvice } from "../landofile/secret-command-advice.ts";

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

/** Refuses a direct reference in a shell position a lowered command site cannot substitute, with the advice loading gives. */
export const recipeSecretContextRefusal = (
  template: ExpressionTemplate,
  path: readonly (string | number)[],
): { readonly message: string; readonly suggestion: string } | undefined => {
  const references = template.segments.flatMap((segment) =>
    segment.kind === "SecretRefSegment" ? [segment.name] : [],
  );
  const suggestion = references.length === 0 ? undefined : secretCommandAdvice(path, references);
  const context = suggestion === undefined ? undefined : loweredSecretRefusal(template);
  if (suggestion === undefined || context === undefined) return undefined;
  return { message: `Secret references are not supported in ${context}.`, suggestion };
};
