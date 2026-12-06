import { Effect, Result, Schema, SchemaIssue, SchemaTransformation } from "effect";

import {
  type ExpressionAdmissionPolicy,
  LANDOFILE_EXPRESSION_SCOPES,
  LANDOFILE_PLAN_TIME_SCOPES,
  admitExpression,
} from "../expressions/admission.ts";
import type { ExpressionAnalysis } from "../expressions/analysis.ts";
import { ExpressionTemplate } from "../expressions/ast.ts";
import { expressionCauseText } from "../expressions/cause-text.ts";
import { containsExpressionOpener, parseExpressionEither } from "../expressions/parser.ts";
import {
  EXPRESSION_CAUSE,
  EXPRESSION_CAUSE_SUGGESTION,
  PLAIN_TEXT_SLOT_REJECTION,
} from "./authoring-issue-metadata.ts";
import { JSON_SCHEMA_FIELD_PROVENANCE_KEY } from "./json-schema-field-provenance.ts";

// ==== Parsed authoring expressions retain source without resolving values.
export const AuthoringExpressionExpectedType = Schema.Literals([
  "string",
  "number",
  "boolean",
  "array",
  "object",
  "unknown",
]).annotate({
  identifier: "AuthoringExpressionExpectedType",
  title: "Authoring expression expected type",
  description: "Value kind required by the authoring site, or unknown for unconstrained sites.",
});
export type AuthoringExpressionExpectedType = typeof AuthoringExpressionExpectedType.Type;

export const AuthoringExpressionForm = Schema.Literals(["whole", "composite"]).annotate({
  identifier: "AuthoringExpressionForm",
  title: "Authoring expression form",
  description: "Whether an expression occupies the whole value or forms interpolated text.",
});
export type AuthoringExpressionForm = typeof AuthoringExpressionForm.Type;

export const AuthoringExpression = Schema.Struct({
  _tag: Schema.Literal("AuthoringExpression").annotate({
    description: "Parsed authoring expression discriminator.",
  }),
  form: AuthoringExpressionForm.annotate({
    description: "Whole value or composite string interpolation.",
  }),
  expectedType: AuthoringExpressionExpectedType.annotate({
    description: "Value kind required at this authoring site.",
  }),
  source: Schema.String.annotate({
    description: "Original expression source, preserved verbatim for encoding.",
  }),
  template: ExpressionTemplate.annotate({
    description: "Parsed expression template, never evaluated during authoring validation.",
  }),
  scopes: Schema.Array(Schema.String).annotate({
    description:
      "Sorted unique context scope heads referenced by the template. The service scope exposes only service.port at service command, entrypoint, extraArgs, and container probe command sites.",
  }),
}).annotate({
  identifier: "AuthoringExpression",
  title: "Authoring expression",
  description: "A parsed, statically checked expression occupying a typed Landofile authoring site.",
});
export type AuthoringExpression = typeof AuthoringExpression.Type;

// ==== Classification depends on parsed segments, including literal escapes.
export type AuthoringSourceClass = "plain" | "expression" | "invalid";

const parseAuthoringSource = (source: string) => parseExpressionEither(source, { filePath: "<authoring>" });

const hasExpression = (template: ExpressionTemplate): boolean =>
  template.segments.some((segment) => {
    switch (segment.kind) {
      case "LiteralSegment":
      case "CommentSegment":
        return false;
      case "InterpolationSegment":
      case "ShellParamSegment":
      case "SecretRefSegment":
        return true;
      default:
        return segment satisfies never;
    }
  });

// Bare `$NAME` stays an expression segment, but parsing fails exactly where the loader's
// preserve-mode parse does, so a malformed `${...}` is invalid here too.
export const classifyAuthoringSource = (source: string): AuthoringSourceClass =>
  Result.match(parseAuthoringSource(source), {
    onFailure: () => (containsExpressionOpener(source) ? "invalid" : "plain"),
    onSuccess: (template) => (hasExpression(template) ? "expression" : "plain"),
  });

export const isPlainAuthoringString = (source: string): boolean =>
  classifyAuthoringSource(source) === "plain";

// ==== A fragment site admits every Landofile scope and helper; the loader narrows them per site.
const slotPolicy = (expectedType: AuthoringExpressionExpectedType): ExpressionAdmissionPolicy => ({
  knownScopes: LANDOFILE_EXPRESSION_SCOPES,
  admittedScopes: LANDOFILE_EXPRESSION_SCOPES,
  helpers: "known",
  shellParameters: "admit",
  secretReferences: "admit",
  value: { kind: expectedType, planTimeScopes: LANDOFILE_PLAN_TIME_SCOPES },
});

/** Scope heads the template reads, counting shell parameters as env and secret references as secrets. */
const templateScopes = (analysis: ExpressionAnalysis): readonly string[] =>
  [
    ...new Set([
      ...analysis.scopes,
      ...(analysis.shellParameters.length > 0 ? ["env"] : []),
      ...(analysis.secretReferences.length > 0 ? ["secrets"] : []),
    ]),
  ].sort();

// ==== Memoized wire-to-expression slots enforce the site's static constraints.
const slots = new Map<AuthoringExpressionExpectedType, Schema.Codec<AuthoringExpression, string>>();

// JSON Schema approximates syntax only; parsed scope/type checks remain authoritative.
export const wholeTemplatePattern = /^\{\{(?!#)-?(?:(?!\{\{|\}\})[\s\S])+?-?\}\}(?![\s\S])/;
const compositeTemplatePattern =
  /^(?:\{\{\{\{|\$\$\{|\{\{#(?:(?!#\}\})[\s\S])*#\}\}|(?!\{\{|\$\$\{|\$\{|\$[A-Za-z_])[\s\S])*(?:\{\{(?!#)(?:(?!\{\{|\}\})[\s\S])+\}\}|\$(?:[A-Za-z_][A-Za-z0-9_]*|\{(?:secret:[^}]+|[A-Za-z_][A-Za-z0-9_]*(?:(?::-|-|:\?|:\+)[^}]*)?)\}))/;

export const authoringExpressionSlot = (
  expectedType: AuthoringExpressionExpectedType,
): Schema.Codec<AuthoringExpression, string> => {
  const cached = slots.get(expectedType);
  if (cached !== undefined) return cached;
  const slot = Schema.String.check(
    Schema.makeFilter(() => true, {
      "~structural": true,
      toJsonSchema: () => ({
        pattern: (expectedType === "string" ? compositeTemplatePattern : wholeTemplatePattern).source,
      }),
    }),
  )
    .annotate({ [JSON_SCHEMA_FIELD_PROVENANCE_KEY]: { role: "expression-arm" } })
    .pipe(
      Schema.decodeTo(
        Schema.toType(AuthoringExpression),
        SchemaTransformation.transformEffect<AuthoringExpression, string>({
          decode: (source, options) => {
            const fail = (message: string, annotations: Record<string, unknown>) =>
              Effect.fail(new SchemaIssue.InvalidValue({ message, ...annotations }, source, options));
            const parsed = parseAuthoringSource(source);
            if (Result.isFailure(parsed)) return fail(parsed.failure.message, {});
            const template = parsed.success;
            if (!hasExpression(template))
              return fail("Expected an expression, not plain text.", { [PLAIN_TEXT_SLOT_REJECTION]: true });
            const admission = admitExpression(template, slotPolicy(expectedType));
            if (admission._tag === "Rejected") {
              const [cause] = admission.causes;
              const { message, suggestion } = expressionCauseText(cause);
              return fail(message, {
                [EXPRESSION_CAUSE]: JSON.stringify(cause),
                [EXPRESSION_CAUSE_SUGGESTION]: suggestion,
              });
            }
            return Effect.succeed({
              _tag: "AuthoringExpression" as const,
              form: template.whole ? "whole" : "composite",
              expectedType,
              source,
              template,
              scopes: templateScopes(admission.analysis),
            });
          },
          encode: (expression) => Effect.succeed(expression.source),
        }),
      ),
    );
  slots.set(expectedType, slot);
  return slot;
};
