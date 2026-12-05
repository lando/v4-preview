import { Effect, Result, Schema, SchemaIssue, SchemaTransformation } from "effect";

import { ExpressionTemplate } from "../expressions/ast.ts";
import { EXPRESSION_HELPER_NAMES } from "../expressions/evaluator.ts";
import { parseExpressionEither } from "../expressions/parser.ts";
import { PLAIN_TEXT_SLOT_REJECTION } from "./authoring-issue-metadata.ts";
import { JSON_SCHEMA_FIELD_PROVENANCE_KEY } from "./json-schema-field-provenance.ts";
import { type AuthoringTemplateAnalysis, analyzeAuthoringTemplate } from "./landofile-authoring-analysis.ts";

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

export const AUTHORING_EXPRESSION_SCOPES: ReadonlyArray<string> = [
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
  "proxy",
  "item",
  "key",
];
const allowedScopes = new Set(AUTHORING_EXPRESSION_SCOPES);

// ==== Classification depends on parsed segments, including literal escapes.
export type AuthoringSourceClass = "plain" | "expression" | "invalid";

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

export const classifyAuthoringSource = (source: string): AuthoringSourceClass => {
  const parsed = parseExpressionEither(source, { filePath: "<authoring>" });
  return Result.match(parsed, {
    onFailure: () => (source.includes("{{") ? "invalid" : "plain"),
    onSuccess: (template) => (hasExpression(template) ? "expression" : "plain"),
  });
};

export const isPlainAuthoringString = (source: string): boolean =>
  classifyAuthoringSource(source) === "plain";

// ==== Site checks: every branch of a multi-kind site words a shared failure alike, so it reports once.
const PLAN_TIME_SCOPES: ReadonlySet<string> = new Set(["app", "proxy", "service", "services"]);

const named = (noun: string, names: readonly string[]): string =>
  `${noun}${names.length === 1 ? "" : "s"} ${names.map((name) => `"${name}"`).join(", ")}`;

const unknownNames = (analysis: AuthoringTemplateAnalysis): string | undefined => {
  const scopes = analysis.scopes.filter((head) => !allowedScopes.has(head));
  if (scopes.length > 0) return `Expression references unknown ${named("scope", scopes)}.`;
  const helpers = [...analysis.callees].filter((callee) => !EXPRESSION_HELPER_NAMES.has(callee));
  return helpers.length > 0 ? `Expression calls unknown ${named("helper", helpers)}.` : undefined;
};

const withArticle = (kind: AuthoringExpressionExpectedType): string =>
  `${kind === "array" || kind === "object" ? "an" : "a"} ${kind}`;

// A branch reports a mismatch only when every branch of its site rejects, so the message names no kind.
const kindMismatch = (
  template: ExpressionTemplate,
  analysis: AuthoringTemplateAnalysis,
  expectedType: AuthoringExpressionExpectedType,
): string | undefined => {
  if (!template.whole && expectedType !== "string")
    return "This field does not take text, but this template builds text. Use one {{ }} with nothing around it.";
  if (expectedType === "unknown") return undefined;
  const inferred = analysis.inferredType;
  const planTime = analysis.scopes.filter((head) => PLAN_TIME_SCOPES.has(head));
  const planTimeText = `Plan-time ${named("scope", planTime)} can only fill text fields`;
  // No branch fits: a text branch refuses the value and every other branch refuses the scope.
  if (template.whole && planTime.length > 0 && inferred !== "unknown" && inferred !== "string")
    return `${planTimeText}, but the expression returns ${withArticle(inferred)}.`;
  if (template.whole && inferred !== "unknown" && inferred !== expectedType)
    return `The expression returns ${withArticle(inferred)}, which this field does not accept.`;
  return planTime.length > 0 && expectedType !== "string" ? `${planTimeText}.` : undefined;
};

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
            const fail = (message: string, plainText = false) =>
              Effect.fail(
                new SchemaIssue.InvalidValue(
                  { message, [PLAIN_TEXT_SLOT_REJECTION]: plainText },
                  source,
                  options,
                ),
              );
            const parsed = parseExpressionEither(source, { filePath: "<authoring>" });
            if (Result.isFailure(parsed)) return fail(parsed.failure.message);
            const template = parsed.success;
            if (!hasExpression(template)) return fail("Expected an expression, not plain text.", true);
            const analysis = analyzeAuthoringTemplate(template);
            const rejection = unknownNames(analysis) ?? kindMismatch(template, analysis, expectedType);
            if (rejection !== undefined) return fail(rejection);
            return Effect.succeed({
              _tag: "AuthoringExpression" as const,
              form: template.whole ? "whole" : "composite",
              expectedType,
              source,
              template,
              scopes: analysis.scopes,
            });
          },
          encode: (expression) => Effect.succeed(expression.source),
        }),
      ),
    );
  slots.set(expectedType, slot);
  return slot;
};
