import { Result } from "effect";
import {
  type ExpressionAdmissionPolicy,
  type ExpressionCause,
  LANDOFILE_EXPRESSION_SCOPES,
  LANDOFILE_VALUE_SCOPES,
  admitExpression,
} from "../expressions/admission.ts";
import type { ExpressionTemplate } from "../expressions/ast.ts";
import { expressionCauseText } from "../expressions/cause-text.ts";
import { containsExpressionOpener, parseLandofileValueEither } from "../expressions/parser.ts";
import { expressionScopeMembers, expressionTouchesOnlyScopes } from "../expressions/scopes.ts";
import { ConfigLintRule } from "../schema/config-lint-rules.ts";
import {
  INVOCATION_SCOPES,
  commandShellAt,
  executableExpressionPath,
  extraHostListPath,
  servicePortExpression,
} from "./execution-site-paths.ts";
import { extraHostTemplates } from "./extra-host-entry.ts";
import { inertLandofilePath } from "./inert-paths.ts";
import { keyExpressionRefusal, keyValueEntryHasExpression, keyValueEntryText } from "./key-value-entries.ts";
import { loweredSecretRefusal } from "./lowered-secret.ts";
import { routeReadRefusal } from "./route-read-refusal.ts";
import { eligibleBindingPath, secretReferenceSite } from "./secret-binding-sites.ts";
import { unsupportedSecretReference } from "./secret-reference-advice.ts";
import { servicePortRefusal } from "./service-port-refusal.ts";
import { authoredShellDialect } from "./shell-dialect.ts";
import { landofilePolicyPath, variantConfigAt } from "./variant-path.ts";

type ConfigPath = readonly (string | number)[];

export interface AuthoredValueContext {
  readonly filePath: string;
  /** The caller runs a whole `load()` or `import()` call with a literal path, as Landofile loading does. */
  readonly loads?: boolean;
  /** The authored document, which names the service type and readiness target secret advice depends on. */
  readonly document?: unknown;
  readonly defaultServiceType?: string;
  /**
   * Skip the checks that hold only once loading reads the value (an `extra_hosts` hostname, route
   * reads, deferred scopes, and the self `service` read) for a value loading may never read.
   */
  readonly deferReadChecks?: boolean;
}

interface RefusalText {
  readonly message: string;
  readonly suggestion: string;
}

export type AuthoredValueRefusal =
  | ({ readonly reason: "parse" } & RefusalText)
  | ({
      readonly reason: "key-expression" | "extra-host-key" | "route-read" | "service-port";
      readonly rule: typeof ConfigLintRule.UnsupportedExpression;
    } & RefusalText)
  | ({ readonly reason: "deferred-scope"; readonly scope: string } & RefusalText)
  | ({
      readonly reason: "secret-reference";
      readonly rule: typeof ConfigLintRule.UnsupportedSecretReference;
      readonly references: readonly string[];
    } & RefusalText)
  | ({
      readonly reason: "expression";
      /** Unknown names are invalid at every site and keep the schema decode's rule-less finding. */
      readonly rule: typeof ConfigLintRule.UnsupportedExpression | undefined;
      readonly causes: readonly [ExpressionCause, ...ExpressionCause[]];
    } & RefusalText);

/** The text that holds the expression (a list entry's value after `KEY=`) and its parsed template. */
export interface AuthoredExpression {
  readonly text: string;
  readonly template: ExpressionTemplate;
}

/** A list-form `extra_hosts` entry: its first literal separator and the hostname/address split there. */
export interface ExtraHostEntry {
  readonly separator: number | undefined;
  readonly parts: ReturnType<typeof extraHostTemplates>;
}

export type AuthoredValueDecision =
  | { readonly _tag: "Literal" }
  | ({
      readonly _tag: "Admitted";
      readonly extraHost?: ExtraHostEntry;
    } & AuthoredExpression)
  | {
      readonly _tag: "Refused";
      readonly refusal: AuthoredValueRefusal;
      readonly parsed: AuthoredExpression | undefined;
    };

const LITERAL: AuthoredValueDecision = { _tag: "Literal" };

const DEFERRED_SCOPES = ["service", "sources", "generates", "checksum", "timestamp"] as const;

const sitePolicy = (
  template: ExpressionTemplate,
  site: { readonly executable: boolean; readonly bindsSecrets: boolean; readonly readsSelf: boolean },
): ExpressionAdmissionPolicy => ({
  knownScopes: LANDOFILE_EXPRESSION_SCOPES,
  admittedScopes: [
    ...LANDOFILE_VALUE_SCOPES,
    ...(site.bindsSecrets && expressionScopeMembers(template, "secrets").analyzable ? ["secrets"] : []),
    ...(site.executable ? INVOCATION_SCOPES : []),
    ...(site.readsSelf ? ["service"] : []),
  ],
  helpers: "pure",
  shellParameters: "reject",
  // Secret references outside a binding or lowered command site are refused before admission.
  secretReferences: "admit",
});

const refused = (refusal: AuthoredValueRefusal, parsed?: AuthoredExpression): AuthoredValueDecision => ({
  _tag: "Refused",
  refusal,
  parsed,
});

const unsupported = (
  reason: "key-expression" | "extra-host-key" | "route-read" | "service-port",
  text: RefusalText,
): AuthoredValueRefusal => ({ reason, rule: ConfigLintRule.UnsupportedExpression, ...text });

/** Classify authored text without evaluating it. */
export const decideAuthoredValue = (
  value: string,
  authored: ConfigPath,
  context: AuthoredValueContext,
): AuthoredValueDecision => {
  const path = landofilePolicyPath(authored);
  if (!containsExpressionOpener(value) || inertLandofilePath(path)) return LITERAL;
  const document =
    path !== authored && typeof authored[1] === "number"
      ? variantConfigAt(context.document, authored[1])
      : context.document;
  if (keyValueEntryHasExpression(value, path, context.filePath))
    return refused(unsupported("key-expression", keyExpressionRefusal(path)));
  const text = keyValueEntryText(value, path);
  const extraHost = extraHostListPath(path);
  let separator: number | undefined;
  const result = parseLandofileValueEither(text, {
    filePath: context.filePath,
    ...(extraHost
      ? {
          literalSeparator: {
            characters: ":=",
            onMatch: (offset: number) => {
              separator = offset;
            },
          },
        }
      : {}),
  });
  if (Result.isFailure(result))
    return refused({
      reason: "parse",
      message: result.failure.message,
      suggestion: result.failure.remediation,
    });
  const template = result.success;
  const parsed = { text, template };
  const parts = extraHost ? extraHostTemplates(template) : undefined;
  const read = context.deferReadChecks !== true;
  if (read && parts !== undefined && !expressionTouchesOnlyScopes(parts.host, ["recipe", "env"]))
    return refused(
      unsupported("extra-host-key", {
        message: `Key expressions are not supported at ${path.join(".")}.`,
        suggestion:
          "Build the hostname before = or : from literal text, recipe, and env; only the address after it can read plan-time scopes.",
      }),
      parsed,
    );
  const route = read ? routeReadRefusal(template, path) : undefined;
  if (route !== undefined) return refused(unsupported("route-read", route), parsed);
  const executable = executableExpressionPath(path);
  const scope =
    read && executable
      ? DEFERRED_SCOPES.find((scope) => {
          if (scope === "service" && path[0] === "events") return false;
          const reads = expressionScopeMembers(template, scope);
          return !reads.analyzable || reads.members.size > 0;
        })
      : undefined;
  if (scope !== undefined)
    return refused(
      {
        reason: "deferred-scope",
        scope,
        message: `Invocation scope ${scope} is not implemented.`,
        suggestion: `Replace ${scope} at ${path.join(".")} with declared flags, args, task identity, raw input, or a tooling var; ${scope} invocation metadata is not available yet.`,
      },
      parsed,
    );
  const self = servicePortExpression(template, path);
  if (read && (self === "unsupported-site" || self === "unsupported-member"))
    return refused(unsupported("service-port", servicePortRefusal(self)), parsed);
  const references = template.segments.flatMap((segment) =>
    segment.kind === "SecretRefSegment" ? [segment.name] : [],
  );
  const bindable = eligibleBindingPath(path);
  const unboundReferences = references.length > 0 && !bindable;
  const lowered = unboundReferences && secretReferenceSite(path) === "lowered-command";
  // Layered composition can change a service target after this source loads; a literal target
  // is known here, while a template target makes the shared refusal check dialect-ambiguous.
  const secretContext = lowered
    ? loweredSecretRefusal(template, authoredShellDialect(path, document))
    : undefined;
  if (unboundReferences && (!lowered || secretContext !== undefined))
    return refused(
      {
        reason: "secret-reference",
        rule: ConfigLintRule.UnsupportedSecretReference,
        references,
        ...unsupportedSecretReference({
          path,
          value,
          references,
          ...(secretContext === undefined ? {} : { context: secretContext }),
          ...(document === undefined ? {} : { document }),
          ...(context.defaultServiceType === undefined
            ? {}
            : { defaultServiceType: context.defaultServiceType }),
        }),
      },
      parsed,
    );
  const admission = admitExpression(
    template,
    sitePolicy(template, {
      executable,
      bindsSecrets: bindable || lowered,
      // A deferred value admits the self scope; whether this site may read it is the deferred check.
      readsSelf: !read || self === "supported" || self === "route-fact",
    }),
  );
  if (admission._tag === "Rejected") {
    const [cause] = admission.causes;
    const unknownName = cause._tag === "UnknownScope" || cause._tag === "UnknownHelper";
    return refused(
      {
        reason: "expression",
        rule: unknownName ? undefined : ConfigLintRule.UnsupportedExpression,
        causes: admission.causes,
        ...expressionCauseText(cause, { shell: commandShellAt(path), loads: context.loads === true }),
      },
      parsed,
    );
  }
  return {
    _tag: "Admitted",
    ...parsed,
    ...(extraHost ? { extraHost: { separator, parts } } : {}),
  };
};
