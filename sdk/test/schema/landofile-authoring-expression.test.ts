import { describe, expect, test } from "bun:test";
import * as expressions from "@lando/sdk/expressions";
import * as authoring from "@lando/sdk/schema";
import { Result, Schema } from "effect";

// ==== Authoring expression contracts through public SDK exports.
describe("authoring expression slots", () => {
  test("exposes helper names when helpers are supported or deferred", () => {
    // Given / When
    const names = expressions.EXPRESSION_HELPER_NAMES;
    // Then
    expect(names.has("default") && names.has("load") && names.has("path.join")).toBe(true);
  });

  test("retains the parsed whole expression when decoding a string site", () => {
    // Given
    const source = '{{ env.X | default("a") }}';
    const slot = authoring.authoringExpressionSlot("string");
    // When
    const result = Schema.decodeUnknownResult(slot)(source);
    // Then
    expect(Result.isSuccess(result)).toBe(true);
    if (Result.isSuccess(result)) {
      expect(result.success).toMatchObject({
        _tag: "AuthoringExpression",
        form: "whole",
        expectedType: "string",
        scopes: ["env"],
        template: { whole: true },
      });
    }
  });

  test("preserves exact source when encoding a decoded expression", () => {
    // Given
    const source = '{{ env.X | default("a") }}';
    const slot = authoring.authoringExpressionSlot("string");
    const decoded = Schema.decodeUnknownSync(slot)(source);
    // When
    const encoded = Schema.encodeSync(slot)(decoded);
    // Then
    expect(encoded).toBe(source);
  });

  test.each([
    ["number", "v{{ env.V }}"],
    ["number", "  {{ number(env.PORT) }}  "],
    ["number", "  {{- number(env.PORT) -}}  "],
    ["number", "{{ number(env.PORT) }}\n"],
    ["string", "{{ nope.x }}"],
    ["string", "{{ frobnicate(env.X) }}"],
    ["boolean", "{{ length(app.name) }}"],
    ["string", "plain"],
    ["string", "{{ env.X"],
    ["number", "${VAR:-x}"],
    ["string", "{{ number(env.PORT) }}"],
    ["string", "{{ boolean(env.FLAG) }}"],
    ["boolean", "{{ app.primary }}"],
    ["number", "{{ router.port }}"],
    ["array", "{{ services.names }}"],
  ] as const)("rejects a %s site when its source is %s", (kind, source) => {
    // Given
    const slot = authoring.authoringExpressionSlot(kind);
    // When
    const result = Schema.decodeUnknownResult(slot)(source);
    // Then
    expect(Result.isFailure(result)).toBe(true);
  });

  test.each([
    ["number", "{{ number(env.PORT) }}"],
    ["number", "{{ env.PORT | number }}"],
    ["number", "{{- number(env.PORT) -}}"],
    ["number", "{{- number(env.PORT) }}"],
    ["number", "{{ number(env.PORT) -}}"],
    ["boolean", "{{ boolean(env.FLAG) }}"],
    ["boolean", "{{ env.FLAG | boolean }}"],
  ] as const)("accepts %s converter source %s", (kind, source) => {
    // Given / When / Then
    expect(
      Result.isSuccess(Schema.decodeUnknownResult(authoring.authoringExpressionSlot(kind))(source)),
    ).toBe(true);
  });

  test("classifies escaped interpolation as plain when parsing yields literals", () => {
    // Given
    const source = "{{{{ literal";
    // When
    const classification = authoring.classifyAuthoringSource(source);
    // Then
    expect(classification).toBe("plain");
  });

  test("classifies Actions-style text as plain and decodes a neighboring authoring tag", () => {
    const literal = "${{ fromJSON('{{') }}";
    const mixed = `${literal}{{ env.NAME }}`;
    expect(authoring.classifyAuthoringSource(literal)).toBe("plain");
    expect(Schema.decodeUnknownSync(authoring.authoringExpressionSlot("string"))(mixed)).toMatchObject({
      form: "composite",
      scopes: ["env"],
      template: { segments: [{ kind: "LiteralSegment", text: literal }, { kind: "InterpolationSegment" }] },
    });
  });

  test.each(["path=${1:-/}; echo ${path}", "${@}", "${value%/*}", "${FOO:=x}"])(
    "classifies shell text the loader cannot parse, %s, as invalid",
    (source) => {
      expect(authoring.classifyAuthoringSource(source)).toBe("invalid");
    },
  );

  test("excludes expressions when checking plain authoring strings", () => {
    // Given
    const source = "{{ env.X }}";
    // When
    const plain = authoring.isPlainAuthoringString(source);
    // Then
    expect(plain).toBe(false);
  });

  test("treats and/or operand agreement like default rather than as boolean", () => {
    // Given
    const stringSlot = authoring.authoringExpressionSlot("string");
    const booleanSlot = authoring.authoringExpressionSlot("boolean");
    // When / Then
    expect(Result.isSuccess(Schema.decodeUnknownResult(stringSlot)('{{ and(true, "x") }}'))).toBe(true);
    expect(Result.isSuccess(Schema.decodeUnknownResult(booleanSlot)("{{ and(true, true) }}"))).toBe(true);
    expect(Result.isFailure(Schema.decodeUnknownResult(stringSlot)("{{ not(false) }}"))).toBe(true);
  });

  test("does not classify regexMatch as a boolean helper", () => {
    // Given
    const stringSlot = authoring.authoringExpressionSlot("string");
    // When
    const result = Schema.decodeUnknownResult(stringSlot)('{{ regexMatch("abc", "a") }}');
    // Then
    expect(Result.isSuccess(result)).toBe(true);
  });

  test("refuses a braced shell parameter under the reason loading refuses it with", () => {
    // Given
    const slot = authoring.authoringExpressionSlot("string");
    // When
    const result = Schema.decodeUnknownResult(slot)("{{ env.X }}-${VAR:-x}");
    // Then
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result))
      expect(
        authoring.validationIssuesFromSchemaIssue(result.failure.issue).map(({ reason }) => reason),
      ).toEqual(["unsupported-expression"]);
  });
});
