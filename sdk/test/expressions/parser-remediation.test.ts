import { expect, test } from "bun:test";
import { parseExpressionEither } from "@lando/sdk/expressions";
import { Result } from "effect";

test("recommends default() for an unsupported ?? without echoing either operand", () => {
  const parsed = parseExpressionEither('{{ env.DEBUG ?? "private-fallback" }}', {
    filePath: "config.yml",
  });
  if (Result.isSuccess(parsed)) throw new Error("expected an unsupported operator");
  expect(parsed.failure).toMatchObject({ _tag: "LandofileExpressionParseError", line: 1, column: 14 });
  expect(parsed.failure.message).toContain("??");
  expect(parsed.failure.remediation).toContain("default(value, fallback)");
  expect(parsed.failure.remediation).not.toContain("private-fallback");
});

test.each(["${NAME", "${#NAME}", "${NAME:=value}"])(
  "shell parameter errors explain escaping: %s",
  (source) => {
    const parsed = parseExpressionEither(source, { filePath: "config.yml" });
    expect(Result.isFailure(parsed)).toBe(true);
    if (Result.isFailure(parsed))
      expect(parsed.failure.remediation).toBe(
        "Lando reads ${...} as an expression. Write $${...} to keep the text as written.",
      );
  },
);

test.each(["{{ env.NAME", "${secret:}"])("other parser errors explain expression syntax: %s", (source) => {
  const parsed = parseExpressionEither(source, { filePath: "config.yml" });
  expect(Result.isFailure(parsed)).toBe(true);
  if (Result.isFailure(parsed))
    expect(parsed.failure.remediation).toBe("Fix the {{ }} expression, or write {{{{ to keep {{ as text.");
});

test.each([String.raw`{{ '\d' }}`, String.raw`{{ "\u123" }}`, String.raw`{{ "\'" }}`])(
  "rejects invalid expression string escapes: %s",
  (source) => {
    const parsed = parseExpressionEither(source, { filePath: "config.yml" });
    expect(Result.isFailure(parsed)).toBe(true);
    if (Result.isFailure(parsed)) {
      expect(parsed.failure.column).toBe(5);
      expect(parsed.failure.remediation).toContain("\\\\");
    }
  },
);

test("rejects an expression decimal outside the finite range", () => {
  const parsed = parseExpressionEither(`{{ ${"9".repeat(400)} }}`, { filePath: "config.yml" });
  expect(Result.isFailure(parsed)).toBe(true);
  if (Result.isFailure(parsed)) expect(parsed.failure.column).toBe(4);
});
