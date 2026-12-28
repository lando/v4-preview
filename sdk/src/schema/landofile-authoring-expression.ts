import { Effect, Result, Schema, SchemaIssue, SchemaTransformation } from "effect";

import { admitExpression, landofileFragmentPolicy } from "../expressions/admission.ts";
import { ExpressionValueKind } from "../expressions/analysis.ts";
import { ExpressionTemplate } from "../expressions/ast.ts";
import { expressionCauseText } from "../expressions/cause-text.ts";
import { containsExpressionOpener, parseLandofileValueEither } from "../expressions/parser.ts";
import {
  EXPRESSION_CAUSE,
  EXPRESSION_CAUSE_SUGGESTION,
  PLAIN_TEXT_SLOT_REJECTION,
} from "./authoring-issue-metadata.ts";
import {
  compositeTemplatePattern,
  secretCompositeTemplatePattern,
  wholeSecretOrCompositePattern,
  wholeTagPattern,
} from "./authoring-text-pattern.ts";
import { ConfigLintRule } from "./config-lint-rules.ts";
import { SchemaExpressionSlotAnnotationId } from "./expression-slot.ts";

// ==== Parsed authoring expressions retain source without resolving values.
// The published name for the expression value kinds, as an authoring site requires them.
export const AuthoringExpressionExpectedType = ExpressionValueKind.annotate({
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

const parseAuthoringSource = (source: string) =>
  parseLandofileValueEither(source, { filePath: "<authoring>" });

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

// The loader's parse: bare `$NAME` is literal text, and a malformed `${...}` is invalid.
export const classifyAuthoringSource = (source: string): AuthoringSourceClass =>
  Result.match(parseAuthoringSource(source), {
    onFailure: () => (containsExpressionOpener(source) ? "invalid" : "plain"),
    onSuccess: (template) => (hasExpression(template) ? "expression" : "plain"),
  });

export const isPlainAuthoringString = (source: string): boolean =>
  classifyAuthoringSource(source) === "plain";

const ExpressionSource = Schema.String.annotate({ [SchemaExpressionSlotAnnotationId]: true });

// ==== Memoized wire-to-expression slots enforce the site's static constraints.
const slots = new Map<string, Schema.Codec<AuthoringExpression, string>>();

// JSON Schema approximates syntax only; parsed scope/type checks remain authoritative.
export const wholeTemplatePattern = wholeTagPattern;

/**
 * Where a string site takes `${secret:...}`. For `whole`, only the published pattern refuses text around
 * a reference: the slot still parses it, so lint can name the entry and what to write instead.
 */
export type SecretAdmission = "anywhere" | "whole";
const STRING_PATTERNS = {
  none: compositeTemplatePattern,
  anywhere: secretCompositeTemplatePattern,
  whole: wholeSecretOrCompositePattern,
} as const;

export const authoringExpressionSlot = (
  expectedType: AuthoringExpressionExpectedType,
  options?: { readonly admitSecrets?: SecretAdmission | undefined },
): Schema.Codec<AuthoringExpression, string> => {
  const admitSecrets = (expectedType === "string" ? options?.admitSecrets : undefined) ?? "none";
  const cacheKey = `${expectedType}:${admitSecrets}`;
  const cached = slots.get(cacheKey);
  if (cached !== undefined) return cached;
  const pattern = expectedType === "string" ? STRING_PATTERNS[admitSecrets] : wholeTemplatePattern;
  const slot = ExpressionSource.check(
    Schema.makeFilter(() => true, {
      "~structural": true,
      toJsonSchema: () => ({
        pattern: pattern.source,
      }),
    }),
  ).pipe(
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
          const admission = admitExpression(
            template,
            landofileFragmentPolicy(expectedType, {
              secretReferences: admitSecrets === "none" ? "reject" : "admit",
            }),
          );
          if (admission._tag === "Rejected") {
            const [cause] = admission.causes;
            const { message, suggestion } = expressionCauseText(cause);
            const reason =
              cause._tag === "ShellParameter"
                ? ConfigLintRule.UnsupportedExpression
                : cause._tag === "SecretNotAdmitted"
                  ? ConfigLintRule.UnsupportedSecretReference
                  : undefined;
            return fail(message, {
              [EXPRESSION_CAUSE]: JSON.stringify(cause),
              [EXPRESSION_CAUSE_SUGGESTION]: suggestion,
              // Lint uses the shared reason to attach site-specific advice.
              ...(reason === undefined ? {} : { "lando/issue-reason": reason }),
            });
          }
          const { scopes, secretReferences } = admission.analysis;
          const scopeHeads = new Set(scopes);
          if (secretReferences.length > 0) scopeHeads.add("secrets");
          return Effect.succeed({
            _tag: "AuthoringExpression" as const,
            form: template.whole ? "whole" : "composite",
            expectedType,
            source,
            template,
            scopes: [...scopeHeads].sort(),
          });
        },
        encode: (expression) => Effect.succeed(expression.source),
      }),
    ),
  );
  slots.set(cacheKey, slot);
  return slot;
};
