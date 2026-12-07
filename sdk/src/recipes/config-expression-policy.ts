import {
  type ExpressionAdmissionPolicy,
  LANDOFILE_EXPRESSION_SCOPES,
  LANDOFILE_VALUE_SCOPES,
} from "../expressions/admission.ts";
import type { ExpressionTemplate } from "../expressions/ast.ts";
import {
  INVOCATION_SCOPES,
  executableExpressionPath,
  servicePortExpression,
} from "../landofile/execution-sites.ts";
import { eligibleBindingPath } from "../landofile/secret-binding-sites.ts";

/**
 * What an authored recipe config string at Landofile `path` may read, for both source compilation
 * and snapshot rendering: load and plan scopes everywhere, invocation scopes at executable tooling
 * and event positions, the self `service` fact where a service process may read it, and secrets
 * only at the Landofile's secret binding sites.
 */
export const recipeConfigExpressionPolicy = (
  template: ExpressionTemplate,
  path: readonly (string | number)[],
): ExpressionAdmissionPolicy => {
  const self = servicePortExpression(template, path);
  const bindingSite = eligibleBindingPath(path);
  return {
    knownScopes: LANDOFILE_EXPRESSION_SCOPES,
    admittedScopes: [
      ...LANDOFILE_VALUE_SCOPES,
      ...(executableExpressionPath(path) ? INVOCATION_SCOPES : []),
      ...(self === "supported" || self === "route-fact" ? ["service"] : []),
      ...(bindingSite ? ["secrets"] : []),
    ],
    helpers: "pure",
    shellParameters: "reject",
    secretReferences: bindingSite ? "admit" : "reject",
  };
};
