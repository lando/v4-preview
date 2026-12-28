import { Schema } from "effect";
import { serviceUrlReads } from "../landofile/service-url-reads.ts";
import { type ExpressionAnalysis, ExpressionValueKind, analyzeExpression } from "./analysis.ts";
import { type ExpressionTemplate, ShellParamOperator } from "./ast.ts";
import { EXPRESSION_HELPER_NAMES, PURE_EXPRESSION_HELPER_NAMES } from "./evaluator.ts";

// ==== Scope vocabulary shared by every site that admits Landofile expressions.
/** Every context scope a Landofile value can name; a site admits some subset. */
export const LANDOFILE_EXPRESSION_SCOPES: ReadonlyArray<string> = [
  "host",
  "env",
  "paths",
  "app",
  "global",
  "recipe",
  "vars",
  "service",
  "services",
  "plugin",
  "info",
  "secrets",
  "globalServices",
  "task",
  "flags",
  "args",
  "raw",
  "sources",
  "generates",
  "checksum",
  "timestamp",
  "event",
  "answers",
  "destination",
  "cwd",
  "router",
  "item",
  "key",
];

/**
 * Scopes every Landofile value site reads: `recipe` and `env`, which load resolves, and the
 * planner-filled `app`, `router`, and `services`. A site adds invocation, self, and secret scopes.
 */
export const LANDOFILE_VALUE_SCOPES: ReadonlyArray<string> = ["app", "router", "recipe", "env", "services"];

/** Scopes the planner fills after validation, always with text. */
export const LANDOFILE_PLAN_TIME_SCOPES: ReadonlyArray<string> = ["app", "router", "service", "services"];

// ==== Why a parsed template is refused. Syntax failures stay the parser's own result.
const Names = Schema.Array(Schema.String);

export const ExpressionCause = Schema.Union([
  Schema.TaggedStruct("UnknownScope", { names: Names }),
  Schema.TaggedStruct("UnknownHelper", { names: Names }),
  Schema.TaggedStruct("ShellParameter", { name: Schema.String, operator: ShellParamOperator }),
  Schema.TaggedStruct("ScopeNotAdmitted", { names: Names, admitted: Names }),
  Schema.TaggedStruct("HelperNotAdmitted", { names: Names }),
  Schema.TaggedStruct("DynamicHelper", {}),
  Schema.TaggedStruct("SecretNotAdmitted", {}),
  Schema.TaggedStruct("Composite", {}),
  Schema.TaggedStruct("PlanTimeScope", { names: Names, returns: Schema.optionalKey(ExpressionValueKind) }),
  Schema.TaggedStruct("KindMismatch", { returns: ExpressionValueKind }),
]).annotate({
  identifier: "ExpressionCause",
  description: "Why a site refuses a parsed expression template, independent of how it is worded.",
});
export type ExpressionCause = typeof ExpressionCause.Type;

// ==== Each site supplies its own policy; the analysis and causes are shared.
export interface ExpressionAdmissionPolicy {
  /** Scope names the document defines; any other head is an unknown scope. */
  readonly knownScopes: ReadonlyArray<string>;
  /** Known scopes this site reads. */
  readonly admittedScopes: ReadonlyArray<string>;
  /** `known` admits every defined helper; `pure` admits only pure helpers named statically. */
  readonly helpers: "known" | "pure";
  readonly shellParameters: "admit" | "reject";
  readonly secretReferences: "admit" | "reject";
  /** The value the site accepts; absent when any form and kind will do. */
  readonly value?: {
    /** `not-text` is a site that refuses text without naming the kinds it takes. */
    readonly kind: ExpressionValueKind | "not-text";
    readonly planTimeScopes: ReadonlyArray<string>;
  };
}

/**
 * A fragment expression slot admits every Landofile scope and helper; the loader narrows them per
 * site. No site expands a braced shell parameter, and secret references are admitted only at
 * binding and lowered-command sites (`secretReferenceSite`).
 */
export const landofileFragmentPolicy = (
  kind: ExpressionValueKind | "not-text",
  options?: { readonly secretReferences?: "admit" | "reject" },
): ExpressionAdmissionPolicy => ({
  knownScopes: LANDOFILE_EXPRESSION_SCOPES,
  admittedScopes: LANDOFILE_EXPRESSION_SCOPES,
  helpers: "known",
  shellParameters: "reject",
  secretReferences: options?.secretReferences ?? "reject",
  value: { kind, planTimeScopes: LANDOFILE_PLAN_TIME_SCOPES },
});

export type ExpressionAdmission =
  | { readonly _tag: "Admitted"; readonly analysis: ExpressionAnalysis }
  | { readonly _tag: "Rejected"; readonly causes: readonly [ExpressionCause, ...ExpressionCause[]] };

/** Whether every `services` read is a public route fact, which resolves when a step runs. */
const readsOnlyRouteFacts = (template: ExpressionTemplate): boolean =>
  serviceUrlReads(template).reads.every(({ kind }) => kind === "route");

const valueCause = (
  template: ExpressionTemplate,
  analysis: ExpressionAnalysis,
  value: NonNullable<ExpressionAdmissionPolicy["value"]>,
): ExpressionCause | undefined => {
  if (!template.whole) return value.kind === "string" ? undefined : { _tag: "Composite" };
  if (value.kind === "unknown") return undefined;
  const planTime = [...analysis.scopes].filter(
    (scope) =>
      value.planTimeScopes.includes(scope) && !(scope === "services" && readsOnlyRouteFacts(template)),
  );
  // Plan-time scopes fill only text fields, where a number renders as text. Any other known result
  // fails at a text field too, so every arm of a multi-kind field names it and reports it once.
  if (planTime.length > 0) {
    const kind = analysis.kind;
    if (kind === "boolean" || kind === "array" || kind === "object")
      return { _tag: "PlanTimeScope", names: planTime, returns: kind };
    return value.kind === "string" ? undefined : { _tag: "PlanTimeScope", names: planTime };
  }
  return value.kind !== "not-text" && analysis.kind !== "unknown" && analysis.kind !== value.kind
    ? { _tag: "KindMismatch", returns: analysis.kind }
    : undefined;
};

/** Admit a parsed template under a site's policy, or list why not, most fundamental cause first. */
export const admitExpression = (
  template: ExpressionTemplate,
  policy: ExpressionAdmissionPolicy,
): ExpressionAdmission => {
  const analysis = analyzeExpression(template);
  const scopes = [...analysis.scopes];
  const callees = [...analysis.callees];
  const known = (scope: string) => policy.knownScopes.includes(scope);
  const unknownScopes = scopes.filter((scope) => !known(scope));
  const unknownHelpers = callees.filter((callee) => !EXPRESSION_HELPER_NAMES.has(callee));
  const [shell] = analysis.shellParameters;
  const deniedScopes = scopes.filter((scope) => known(scope) && !policy.admittedScopes.includes(scope));
  const pure = policy.helpers === "pure";
  const deniedHelpers = pure
    ? callees.filter(
        (callee) => EXPRESSION_HELPER_NAMES.has(callee) && !PURE_EXPRESSION_HELPER_NAMES.has(callee),
      )
    : [];
  const causes: ExpressionCause[] = [
    ...(unknownScopes.length > 0 ? [{ _tag: "UnknownScope", names: unknownScopes } as const] : []),
    ...(unknownHelpers.length > 0 ? [{ _tag: "UnknownHelper", names: unknownHelpers } as const] : []),
    ...(policy.shellParameters === "reject" && shell !== undefined
      ? [{ _tag: "ShellParameter", name: shell.name, operator: shell.operator } as const]
      : []),
    ...(deniedScopes.length > 0
      ? [{ _tag: "ScopeNotAdmitted", names: deniedScopes, admitted: policy.admittedScopes } as const]
      : []),
    ...(deniedHelpers.length > 0 ? [{ _tag: "HelperNotAdmitted", names: deniedHelpers } as const] : []),
    ...(pure && !analysis.dispatchKnown ? [{ _tag: "DynamicHelper" } as const] : []),
    ...(policy.secretReferences === "reject" && analysis.secretReferences.length > 0
      ? [{ _tag: "SecretNotAdmitted" } as const]
      : []),
  ];
  const value = policy.value === undefined ? undefined : valueCause(template, analysis, policy.value);
  if (value !== undefined) causes.push(value);
  const [first, ...rest] = causes;
  return first === undefined
    ? { _tag: "Admitted", analysis }
    : { _tag: "Rejected", causes: [first, ...rest] };
};
