import { expect, test } from "bun:test";
import {
  YamlScalarSyntaxError,
  decimalNumberText,
  decodeYamlDoubleQuoted,
  decodeYamlQuotedScalar,
  decodeYamlSingleQuoted,
  numberText,
  plainYamlScalarProblem,
  quoteYamlScalar,
  resolveYamlPlainKey,
  resolveYamlPlainScalar,
} from "@lando/sdk/yaml";
import { isWellFormedUtf16, toWellFormedUtf16 } from "../../src/yaml/scalar-codec.ts";

test.each([
  ['"a\\x41\\""', 'aA"'],
  ["'it''s \\n'", "it's \\n"],
  ['""', ""],
  ["''", ""],
])("decodes a complete quoted token %s", (token, expected) => {
  expect(decodeYamlQuotedScalar(token)).toBe(expected);
});

test.each([
  ['"private', 8],
  ["'private", 8],
  ['"private"tail', 9],
  ["'private'tail", 9],
  ['"private\\q"', 8],
  ['"private\\"', 10],
  ["private", 0],
] as const)("rejects malformed quoted token %s at its token-relative offset", (token, offset) => {
  expect(() => decodeYamlQuotedScalar(token)).toThrow(
    expect.objectContaining({
      name: "YamlScalarSyntaxError",
      offset,
      message: expect.not.stringContaining("private"),
    }),
  );
});

test("decodes YAML 1.2 escapes including paired surrogate escapes", () => {
  expect(
    decodeYamlDoubleQuoted(String.raw`\0\a\b\t\n\v\f\r\e\ \"\/\\\N\_\L\P\x41\u0042\U0001F600\uD83D\uDE00`),
  ).toBe('\0\x07\b\t\n\v\f\r\x1b "/\\\u0085\u00a0\u2028\u2029AB😀😀');
  expect(decodeYamlDoubleQuoted("\\\t")).toBe("\t");
  expect(decodeYamlSingleQuoted(String.raw`it''s \n`)).toBe(String.raw`it's \n`);
});

test.each(["q", "x1", "u123", "U00110000", "uD800", "uDC00", "uD800\\u0041", ""])(
  "rejects invalid escape %s at its backslash",
  (escapedChar) => {
    try {
      decodeYamlDoubleQuoted(`prefix\\${escapedChar}`);
      throw new Error("Expected invalid escape to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(YamlScalarSyntaxError);
      if (!(error instanceof YamlScalarSyntaxError)) throw error;
      expect(error.offset).toBe(6);
      expect(error.message).not.toContain("prefix");
    }
  },
);

test("types only the canonical spellings and keeps YAML 1.2 text as text", () => {
  expect(
    ["null", "true", "false", "007", "-1.2", "-0", "tRuE", "yes", "-0x1F", "+0o17", "1_000", "0X1F"].map(
      resolveYamlPlainScalar,
    ),
  ).toEqual([null, true, false, 7, -1.2, -0, "tRuE", "yes", "-0x1F", "+0o17", "1_000", "0X1F"]);
  expect(() => resolveYamlPlainScalar("9".repeat(400))).toThrow(YamlScalarSyntaxError);
});

test.each([
  ...["~", "Null", "NULL"].map((text) => [text, "null", /Write null .* or quote the value/] as const),
  ...["True", "TRUE", "False", "FALSE"].map(
    (text) => [text, "a boolean", /Write true or false .* or quote the value/] as const,
  ),
  ...["+1", ".5", "-.5", "1.", "1e3", "1E-3", "0o17", "0x1F", ".inf", "-.Inf", "+.INF", ".nan", ".NaN"].map(
    (text) => [text, "a number", /plain decimal, or quote the value/] as const,
  ),
])("refuses plain %s, which YAML reads as %s", (text, type, remediation) => {
  expect(() => resolveYamlPlainScalar(text)).toThrow(
    expect.objectContaining({
      name: "YamlScalarSyntaxError",
      offset: 0,
      message: `YAML reads this unquoted value as ${type}.`,
      remediation: expect.stringMatching(remediation),
    }),
  );
});

test.each(["80", "-1", "1.5", "true", "false", "null", "tRuE", "-0x1F", "web"])(
  "keeps plain key %s, which YAML reads as the same text",
  (text) => {
    expect(resolveYamlPlainKey(text)).toBe(text);
  },
);

test.each([
  ["True", "a boolean"],
  ["~", "null"],
  ["NULL", "null"],
  ["007", "a number"],
  ["1.0", "a number"],
  ["1.10", "a number"],
  ["-0", "a number"],
  ["0x1F", "a number"],
  ["1e3", "a number"],
  [".inf", "a number"],
  ["1".repeat(30), "a number"],
] as const)("refuses plain key %s, which YAML reads as %s with another spelling", (text, type) => {
  expect(() => resolveYamlPlainKey(text)).toThrow(
    expect.objectContaining({
      name: "YamlScalarSyntaxError",
      offset: 0,
      message: `YAML reads this unquoted key as ${type} and changes its spelling.`,
      remediation: "Quote the key to keep it as written.",
    }),
  );
});

test.each([1e-7, 1e-6, 1e20, 1e21, Number.MAX_VALUE, Number.MIN_VALUE, -0, 0.1 + 0.2])(
  "writes %s as finite round-tripping decimal",
  (value) => {
    const text = decimalNumberText(value);
    expect(text).toMatch(/^-?\d+(?:\.\d+)?$/);
    expect(Object.is(resolveYamlPlainScalar(text), value)).toBe(true);
  },
);

test.each([
  [1e-7, "0.0000001"],
  [1e21, "1000000000000000000000"],
  [-0, "0"],
  [1.5, "1.5"],
] as const)("renders runtime number %s as decimal text", (value, expected) => {
  expect(numberText(value)).toBe(expected);
});

test.each<{ text: string; context: "block" | "flow"; offset: number; message: string }>([
  { text: "b: c", context: "block", offset: 1, message: "nested mapping" },
  { text: "b:", context: "block", offset: 1, message: "nested mapping" },
  { text: "-", context: "block", offset: 0, message: "sequence entry" },
  { text: "- b", context: "block", offset: 0, message: "sequence entry" },
  { text: "?", context: "block", offset: 0, message: "mapping indicator" },
  { text: ":", context: "block", offset: 0, message: "mapping indicator" },
  { text: "? b", context: "block", offset: 0, message: "mapping indicator" },
  { text: ": b", context: "block", offset: 0, message: "mapping indicator" },
  { text: "@x", context: "block", offset: 0, message: "reserved by YAML" },
  { text: "`x", context: "block", offset: 0, message: "reserved by YAML" },
  { text: "%x", context: "block", offset: 0, message: "directive indicator" },
  ...["&x", "*x", "!x", "*/5 * * * *"].map((text) => ({
    text,
    context: "block" as const,
    offset: 0,
    message: "anchor, alias, or tag",
  })),
  { text: "|2", context: "block", offset: 0, message: "block scalar indicator" },
  { text: ">-1", context: "block", offset: 0, message: "block scalar indicator" },
  ...[",a", "]a", "}a"].map((text) => ({
    text,
    context: "block" as const,
    offset: 0,
    message: "flow punctuation",
  })),
  ...["a,b", "a[b", "a]b", "a{b", "a}b"].map((text) => ({
    text,
    context: "flow" as const,
    offset: 1,
    message: "flow punctuation",
  })),
])("explains invalid plain scalar $text at its offset", ({ text, context, offset, message }) => {
  const problem = plainYamlScalarProblem(text, context);
  expect(problem?.offset).toBe(offset);
  expect(problem?.message).toContain(message);
  expect(problem?.remediation).toContain("Quote the whole value");
});

test("keeps legal structural-looking plain scalars", () => {
  for (const value of [
    "8080:80",
    "https://example.com",
    "${VAR}",
    ":host",
    "-1",
    "-foo",
    "a:\u00a0b",
    "-\u3000x",
    "?\u2003y",
  ])
    expect(plainYamlScalarProblem(value, "block")).toBeUndefined();
});

test("quotes raw characters forbidden by YAML", () => {
  const value = "\u007f\u0080\u009f\ufffe\uffff";
  expect(quoteYamlScalar(value)).toBe('"\\u007f\\u0080\\u009f\\ufffe\\uffff"');
});

test("detects and replaces unpaired UTF-16 surrogates", () => {
  for (const text of ["", "plain", "😀", "a\uD83D\uDE00b"]) {
    expect(isWellFormedUtf16(text)).toBe(true);
    expect(toWellFormedUtf16(text)).toBe(text);
  }
  for (const [text, replaced] of [
    ["\uD800", "\uFFFD"],
    ["a\uDC00", "a\uFFFD"],
    ["\uDC00\uD800", "\uFFFD\uFFFD"],
    ["x\uD83Dy", "x\uFFFDy"],
  ] as const) {
    expect(isWellFormedUtf16(text)).toBe(false);
    expect(toWellFormedUtf16(text)).toBe(replaced);
  }
});
