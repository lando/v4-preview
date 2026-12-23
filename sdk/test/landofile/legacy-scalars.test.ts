import { describe, expect, test } from "bun:test";
import { parseLegacyLandofile } from "@lando/sdk/landofile";
import { Effect } from "effect";

import { resolveLegacyLimits } from "../../src/landofile/legacy/limits.ts";
import { parseLegacyTree } from "../../src/landofile/legacy/parse.ts";

describe("legacy multiline scalar folding", () => {
  const cases = [
    {
      style: "double",
      source: '"é  \t\\\r\n \t🚀\t  \r\n  \r\n\r\n  z\\t"',
      value: "é  \t🚀\n\nz\t",
      end: { line: 5, column: 7 },
    },
    {
      style: "single",
      source: "'é''s \t  \r\n \t🚀\tz'",
      value: "é's 🚀\tz",
      end: { line: 2, column: 8 },
    },
    {
      style: "plain",
      source: "é\tpart \t \r\n  \r\n\r\n  🚀",
      value: "é\tpart\n\n🚀",
      end: { line: 4, column: 5 },
    },
  ] as const;

  test.each(cases)(
    "folds $style scalars without shifting their source span",
    ({ style, source, value, end }) => {
      const flow = style === "plain";
      const prefix = flow ? "notes: [" : "notes: ";
      const suffix = flow ? "  \t # comment\r\n]\r\n" : " # comment\r\n";
      const parsed = Effect.runSync(
        parseLegacyLandofile({ mode: "legacy", file: ".lando.yml", content: prefix + source + suffix }),
      );
      const node = parsed.root?.kind === "mapping" ? parsed.root.entries[0]?.value : undefined;
      const scalar = flow && node?.kind === "sequence" ? node.items[0] : node;

      expect(parsed.value).toEqual({ notes: flow ? [value] : value });
      expect(scalar).toMatchObject({
        kind: "scalar",
        style,
        span: {
          start: { line: 1, column: prefix.length + 1, offset: prefix.length },
          end: { ...end, offset: prefix.length + source.length },
        },
      });
    },
  );

  test.each([
    ["double-quoted", '"', '"'],
    ["plain flow", "[", "]"],
  ])(
    "folds a near-limit %s scalar without a multi-second stall (#3029)",
    (style, open, close) => {
      const lines = 349_000;
      const content = `notes: ${open}${"a\n ".repeat(lines)}z${close}\n`;
      const expected = `${"a ".repeat(lines)}z`;

      const start = performance.now();
      const { value } = Effect.runSync(parseLegacyLandofile({ mode: "legacy", file: ".lando.yml", content }));
      const elapsed = performance.now() - start;

      expect(elapsed).toBeLessThan(1_500);
      expect(value).toEqual({ notes: style === "plain flow" ? [expected] : expected });
    },
    30_000,
  );
});

describe("legacy block plain continuations", () => {
  test("folds an indented command and preserves both its span and the sibling span", () => {
    const source = "echo é \t\r\n      one#fragment  \r\n\r\n      \t🚀";
    const prefix = "cmd: ";
    const suffix = "  # note\r\n";
    const content = `${prefix}${source}${suffix}description: next\r\n`;
    const { value, root } = Effect.runSync(
      parseLegacyLandofile({ mode: "legacy", file: ".lando.yml", content }),
    );
    if (root?.kind !== "mapping") throw new Error("Expected mapping");
    expect(value).toEqual({ cmd: "echo é one#fragment\n🚀", description: "next" });
    expect(root.entries[0]?.value.span).toEqual({
      start: { line: 1, column: 6, offset: prefix.length },
      end: { line: 4, column: 10, offset: prefix.length + source.length },
    });
    expect(root.entries[1]?.key.span.start).toEqual({
      line: 5,
      column: 1,
      offset: prefix.length + source.length + suffix.length,
    });
  });

  test.each([
    ["one\ntwo\n", "one two"],
    ["notes:\n    one\n  two\nnext: z\n", { notes: "one two", next: "z" }],
    ["- one\n two\n- three\n", ["one two", "three"]],
    ["notes: 1\n  2\n", { notes: "1 2" }],
    ["notes: one\n  ---\n  ...\n... # end\n", { notes: "one --- ..." }],
    ["notes: one\n\t# comment\nnext: z\n", { notes: "one", next: "z" }],
  ] as const)("projects %j with block plain folding", (content, expected) => {
    const { value } = Effect.runSync(parseLegacyLandofile({ mode: "legacy", file: ".lando.yml", content }));
    expect(value).toEqual(expected);
  });

  test.each([
    ["a: 7\u00a0", { a: "7\u00a0" }],
    ["a:\u00a0b", "a:\u00a0b"],
    ["- \u00a0a\u00a0#b", ["\u00a0a\u00a0#b"]],
    ["-\u00a0b", "-\u00a0b"],
    ["a: [7\u2028, true\ufeff]", { a: ["7\u2028", "true\ufeff"] }],
    ["anchor: &a\u00a0 v\nalias: *a\u00a0", { anchor: "v", alias: "v" }],
  ] as const)("treats only YAML whitespace as syntax in %j", (content, expected) => {
    const { value } = Effect.runSync(parseLegacyLandofile({ mode: "legacy", file: ".lando.yml", content }));
    expect(value).toEqual(expected);
  });

  test.each([
    ["cmd: ---", { cmd: "---" }],
    ["- ...", ["..."]],
    ["k: [---\n]", { k: ["---"] }],
  ] as const)("keeps document marker text inside scalars in %j", (content, expected) => {
    const { value } = Effect.runSync(parseLegacyLandofile({ mode: "legacy", file: ".lando.yml", content }));
    expect(value).toEqual(expected);
  });

  test.each([
    ["a: one\n  two: three\n", 2, 3],
    ["- one\n  two: three\n", 2, 3],
    ["one\n two: three\n", 2, 2],
    ["a: one\n  # comment\n  two\n", 3, 3],
    ["a: one # comment\n  two\n", 2, 3],
    ["a: one\n\ttwo\n", 2, 1],
    ["a: one\n  two\n---\n", 3, 1],
    ["k: [text\n---\n]", 2, 1],
  ] as const)("rejects invalid scalar continuation in %j at its source", (content, line, column) => {
    const error = Effect.runSync(
      Effect.flip(parseLegacyLandofile({ mode: "legacy", file: ".lando.yml", content })),
    );
    expect(error).toMatchObject({ line, column });
    expect(error.remediation).toBeTruthy();
  });

  test("folds a near-limit block plain scalar without a multi-second stall", () => {
    const lines = 349_000;
    const content = `notes: ${"a\n ".repeat(lines)}z\n`;
    const expected = `${"a ".repeat(lines)}z`;

    const start = performance.now();
    const { value } = Effect.runSync(parseLegacyLandofile({ mode: "legacy", file: ".lando.yml", content }));
    const elapsed = performance.now() - start;

    expect(elapsed).toBeLessThan(1_500);
    expect(value).toEqual({ notes: expected });
  });
});

describe("legacy tree — decoded scalar text", () => {
  const cases = [
    ["echo \"hi\" 'there' > ${VAR}#hash # comment", "plain", "echo \"hi\" 'there' > ${VAR}#hash"],
    ["8080:80", "plain", "8080:80"],
    ["https://example.test/a#fragment", "plain", "https://example.test/a#fragment"],
    ["true", "plain", "true"],
    ["null", "plain", "null"],
    ["123", "plain", "123"],
    ["'it''s \\n # literal'", "single", "it's \\n # literal"],
    ['"a # b" # comment', "double", "a # b"],
    [
      '"\\\\\\"\\/\\n\\r\\t\\b\\f\\0\\a\\v\\e\\N\\_\\L\\P"',
      "double",
      '\\"/\n\r\t\b\f\0\x07\v\x1b\u0085\u00a0\u2028\u2029',
    ],
    ['"\\x41\\u00e9\\U0001F680"', "double", "Aé🚀"],
    ["'one\n  two\n\n  three'", "single", "one two\nthree"],
    ['"one\n  two\n\n  three"', "double", "one two\nthree"],
    ['"one\\\n  two"', "double", "onetwo"],
    ['"one\t two"', "double", "one\t two"],
    ["|\n  one\n  two\n\n", "literal", "one\ntwo\n"],
    ["|-\n  one\n\n", "literal", "one"],
    ["|+\n  one\n\n", "literal", "one\n\n"],
    ["|2- # header\n  one\n", "literal", " one"],
    ["|-2 # header\n  one\n", "literal", " one"],
    [">\n  one\n  two\n\n  three\n", "folded", "one two\nthree\n"],
    [">\n  a\n\n    x\n  b\n", "folded", "a\n\n  x\nb\n"],
    [">-\n  one\n    indented\n  two\n", "folded", "one\n  indented\ntwo"],
    [">+\n  one\n\n\n", "folded", "one\n\n\n"],
    ["|\n\n    first\n    \tsecond\n", "literal", "\nfirst\n\tsecond\n"],
    ["|", "literal", ""],
    ["|\n  last", "literal", "last\n"],
    ["|2+\n  one\n    \n", "literal", " one\n   \n"],
    ["|2\n  \t\n", "literal", " \t\n"],
    ['"one\\\n\n  two"', "double", "onetwo"],
    ['"x\\t\n   y"', "double", "x\t y"],
    ['"x\\ \t \n  y"', "double", "x  y"],
    ["'one\r\n  two'", "single", "one two"],
    [">2-\n  one\n  two\n", "folded", " one\n two"],
    [">-2\n  one\n  two\n", "folded", " one\n two"],
  ] as const;
  for (const [content, style, text] of cases) {
    test(`decodes ${JSON.stringify(content)} and retains its scalar style`, () => {
      const { root, value } = Effect.runSync(
        parseLegacyLandofile({ mode: "legacy", file: "scalar.yml", content }),
      );
      expect(root).toMatchObject({ kind: "scalar", style, text });
      if (style !== "plain") expect(value).toBe(text);
    });
  }

  test.each([
    ["|\n  echo hi", "echo hi\n"],
    [">\n  echo hi", "echo hi\n"],
    ["|+\n  echo hi", "echo hi\n"],
    [">+\n  echo hi", "echo hi\n"],
    ["|-\n  echo hi", "echo hi"],
    ["|+\n  echo hi\n ", "echo hi\n\n"],
    [">+\n  ", "\n"],
    [">2+\n   ", " \n"],
  ])("chomps an unterminated block scalar %j at EOF", (source, expected) => {
    const { value } = Effect.runSync(
      parseLegacyLandofile({ mode: "legacy", file: "scalar.yml", content: `cmd: ${source}` }),
    );
    expect(value).toEqual({ cmd: expected });
  });

  for (let digit = 1; digit <= 9; digit += 1) {
    test(`honors explicit indentation ${digit} below a mapping key`, () => {
      // Given
      const content = `key: |${digit}-\n${" ".repeat(digit)}value\n`;
      // When
      const { root } = parseLegacyTree(content, "indent.yml", resolveLegacyLimits());
      // Then
      if (root?.kind !== "mapping") throw new Error("Expected mapping");
      expect(root.entries[0]?.value).toMatchObject({ style: "literal", text: "value" });
    });
  }

  test("preserves UTF-16 source offsets independently of UTF-8 bytes", () => {
    // Given
    const content = 'é: "🚀" # note\r\nz: last\r\n';
    // When
    const { root } = parseLegacyTree(content, "unicode.yml", resolveLegacyLimits());
    // Then
    expect(root?.kind).toBe("mapping");
    if (root?.kind !== "mapping") throw new Error("Expected mapping");
    const value = root.entries[0]?.value;
    expect(value?.span).toEqual({
      start: { line: 1, column: 4, offset: 3 },
      end: { line: 1, column: 8, offset: 7 },
    });
    expect(content.slice(value?.span.start.offset, value?.span.end.offset)).toBe('"🚀"');
    expect(root.entries[1]?.key.span.start).toEqual({ line: 2, column: 1, offset: 16 });
  });

  for (const content of [
    '"\\q"',
    '"\\xZZ"',
    '"\\u123"',
    '"\\U00110000"',
    '"unclosed',
    "'unclosed",
    "|0\n  a",
    "|--\n  a",
    "|2x\n  a",
  ]) {
    test(`rejects malformed scalar ${JSON.stringify(content)}`, () => {
      // Given / When / Then
      expect(() => parseLegacyTree(content, "bad.yml", resolveLegacyLimits())).toThrow();
    });
  }
});
