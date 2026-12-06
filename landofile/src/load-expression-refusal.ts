import { LandofileValidationError } from "@lando/sdk/errors";
import {
  type ExpressionAdmissionPolicy,
  type ExpressionCause,
  type ExpressionTemplate,
  LANDOFILE_EXPRESSION_SCOPES,
  expressionCauseText,
  expressionScopeMembers,
} from "@lando/sdk/expressions";
import {
  INVOCATION_SCOPES,
  commandShellAt,
  executableExpressionPath,
} from "@lando/sdk/landofile/execution-sites";
import { formatValidationIssuePath } from "@lando/sdk/schema";
import type { LandofileLoadSource } from "./load-expression-file.ts";
import { LOAD_DEFERRED_EXPRESSION_SCOPES } from "./recipe-expressions.ts";

type ConfigPath = ReadonlyArray<string | number>;

/** What the load walk already knows about a value site before it admits the template. */
export interface LoadExpressionSite {
  readonly path: ConfigPath;
  /** The site binds `${secret:...}` references, directly or by invocation-time lowering. */
  readonly bindsSecrets: boolean;
  /** The template reads the self `service` fact where this site admits it. */
  readonly readsSelf: boolean;
}

/** Load-owned and planner scopes everywhere, invocation scopes at executable positions, pure helpers only. */
export const loadSitePolicy = (
  template: ExpressionTemplate,
  site: LoadExpressionSite,
): ExpressionAdmissionPolicy => ({
  knownScopes: LANDOFILE_EXPRESSION_SCOPES,
  admittedScopes: [
    ...LOAD_DEFERRED_EXPRESSION_SCOPES,
    ...(site.bindsSecrets && expressionScopeMembers(template, "secrets").analyzable ? ["secrets"] : []),
    ...(executableExpressionPath(site.path) ? INVOCATION_SCOPES : []),
    ...(site.readsSelf ? ["service"] : []),
  ],
  helpers: "pure",
  shellParameters: "reject",
  // Secret references outside a binding site were refused before admission.
  secretReferences: "admit",
});

interface Refusal {
  readonly path: ConfigPath;
  readonly message: string;
  readonly suggestion: string;
  readonly rule?: "unsupported-expression";
  /** The error's own message, which may locate the issue. */
  readonly headline: string;
}

const refusal = (source: LandofileLoadSource, { headline, ...issue }: Refusal) =>
  new LandofileValidationError({
    file: source.sourcePath,
    message: headline,
    remediation: issue.suggestion,
    issues: [{ ...issue, source: { file: source.sourcePath, layer: source.layer, path: issue.path } }],
  });

/**
 * The refusal for a template the site does not admit. Unknown names are invalid at every site, so
 * they keep the validation rule the fragment decode reports them under and the two findings merge.
 */
export const expressionRefusal = (source: LandofileLoadSource, path: ConfigPath, cause: ExpressionCause) => {
  const { message, suggestion } = expressionCauseText(cause, { shell: commandShellAt(path), loads: true });
  const unknownName = cause._tag === "UnknownScope" || cause._tag === "UnknownHelper";
  return refusal(source, {
    path,
    message,
    suggestion,
    ...(unknownName ? {} : { rule: "unsupported-expression" as const }),
    headline: `${formatValidationIssuePath(path)}: ${message}`,
  });
};

/** The refusal for an authored form the load walk never expands, such as a key expression. */
export const unsupportedFormRefusal = (
  source: LandofileLoadSource,
  path: ConfigPath,
  description: string,
) => {
  const message = `${description} are not supported at ${path.join(".")}.`;
  return refusal(source, {
    path,
    message,
    suggestion:
      "Use {{ env.NAME }} for host values, $${NAME} for literal shell text, or a supported deferred scope.",
    rule: "unsupported-expression",
    headline: message,
  });
};
