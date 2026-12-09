import { describe, expect, test } from "bun:test";
import { YAML_DIFFERENCES, type YamlDifference } from "./dialect.ts";
import {
  type Expected,
  READERS,
  type Reader,
  err,
  errAfter,
  errLine,
  ok,
  read,
  readYaml,
  resolveExpected,
  sameValue,
} from "./readers.ts";

interface ReaderExpectation {
  readonly expect: Expected;
  readonly reason: string;
  readonly differsFromYaml?: YamlDifference;
}

interface DialectCase {
  readonly name: string;
  readonly input: string;
  /** The outcome every reader shares unless it states its own below. */
  readonly expect: Expected;
  /** Set when the shared accepted value is a recorded gap from YAML 1.2. */
  readonly differsFromYaml?: YamlDifference;
  readonly landofile?: ReaderExpectation;
  readonly config?: ReaderExpectation;
  readonly recipe?: ReaderExpectation;
}

const NO_BLOCK_SCALARS = {
  config: { expect: err("|"), reason: "config.yml has no block scalars." },
  recipe: { expect: err("|"), reason: "recipe.yml has no block scalars." },
} as const;

const CONFIG_JSON = "config.yml reads a value that starts with [ or { as JSON.";
const configJsonError = { config: { expect: err("["), reason: CONFIG_JSON } } as const;

const RECIPE_BARE_KEYS = "recipe.yml keys are bare identifiers, never quoted.";

const tabsRefusedOn = (line: number) =>
  ({
    landofile: {
      expect: errLine(line),
      reason: "The Landofile refuses every tab character, even inside quotes.",
    },
    recipe: { expect: errLine(line), reason: "recipe.yml refuses every tab character, even inside quotes." },
  }) as const;

const landofileQuoteStart = {
  landofile: {
    expect: errAfter("x: "),
    reason:
      "The Landofile places a malformed quoted scalar at its opening quote, so a rendered template keeps template advice.",
  },
} as const;

const ESCAPES = String.raw`\0\a\b\t\n\v\f\r\e\ \"\/\\\N\_\L\P\x41\u0042\U0001F600\uD83D\uDE00`;

const CASES: ReadonlyArray<DialectCase> = [
  // Plain typing.
  {
    name: "lowercase null, true, and false",
    input: "a: null\nb: true\nc: false",
    expect: ok({ a: null, b: true, c: false }),
  },
  {
    name: "decimals, a leading zero, and negative zero",
    input: "a: 8080\nb: -1\nc: 1.5\nd: 007\ne: -0",
    expect: ok({ a: 8080, b: -1, c: 1.5, d: 7, e: -0 }),
  },
  ...(
    [
      ["capitalized True", "True"],
      ["uppercase FALSE", "FALSE"],
      ["capitalized Null", "Null"],
      ["tilde", "~"],
      ["an exponent", "1e3"],
      ["hex", "0x1F"],
      ["octal", "0o17"],
      ["a plus sign", "+1"],
      ["a bare fraction", ".5"],
      ["a trailing point", "1."],
      ["negative infinity", "-.inf"],
      ["not a number", ".NaN"],
    ] as const
  ).flatMap(
    ([name, spelling]): ReadonlyArray<DialectCase> => [
      { name: `${name} as a value`, input: `x: ${spelling}`, expect: errAfter("x: ") },
      { name: `${name} as a sequence item`, input: `x:\n  - ${spelling}`, expect: errAfter("- ") },
    ],
  ),
  { name: "a YAML-typed flow item", input: "x: [a, True]", expect: err("True"), ...configJsonError },
  { name: "mixed-case tRuE", input: "x: tRuE", expect: ok({ x: "tRuE" }) },
  { name: "yes", input: "x: yes", expect: ok({ x: "yes" }) },
  { name: "signed hex", input: "x: -0x1F", expect: ok({ x: "-0x1F" }), differsFromYaml: "bunSignedRadix" },
  { name: "a decimal past the finite range", input: `x: ${"9".repeat(400)}`, expect: errAfter("x: ") },
  { name: "an empty value", input: "x:", expect: ok({ x: {} }), differsFromYaml: "emptyValue" },
  {
    name: "an empty value before a comment",
    input: "x: # note",
    expect: ok({ x: {} }),
    differsFromYaml: "emptyValue",
  },
  {
    name: "a document of only comments",
    input: "# nothing yet\n",
    expect: ok({}),
    differsFromYaml: "emptyDocument",
  },

  // Double quotes.
  {
    name: "every YAML double-quote escape",
    input: `x: "${ESCAPES}"`,
    expect: ok({ x: '\0\x07\b\t\n\v\f\r\x1b "/\\\u0085\u00a0\u2028\u2029AB😀😀' }),
  },
  { name: "an escaped tab", input: 'x: "a\\\tb"', expect: ok({ x: "a\tb" }), ...tabsRefusedOn(1) },
  { name: "an unknown escape", input: String.raw`x: "a\q"`, expect: err("\\q") },
  { name: "a truncated hex escape", input: String.raw`x: "\x4"`, expect: err("\\x4") },
  { name: "an unpaired surrogate", input: String.raw`x: "\uD800"`, expect: err("\\uD800") },
  { name: "a Windows path in double quotes", input: String.raw`x: "C:\Users\me"`, expect: err("\\Users") },
  {
    name: "text after the closing quote",
    input: 'x: "a" b',
    expect: errAfter('"a"'),
    ...landofileQuoteStart,
  },
  {
    name: "a comment touching the closing quote",
    input: 'x: "a"#b',
    expect: errAfter('"a"'),
    ...landofileQuoteStart,
  },
  { name: "an unterminated double quote", input: 'x: "a', expect: errAfter('"a'), ...landofileQuoteStart },
  { name: "a quoted template", input: 'x: "{{ app.name }}"', expect: ok({ x: "{{ app.name }}" }) },
  { name: "an unquoted template", input: "x: {{ app.name }}", expect: err("{{") },

  // Single quotes.
  { name: "a doubled apostrophe", input: "x: 'it''s'", expect: ok({ x: "it's" }) },
  { name: "an apostrophe alone", input: "x: ''''", expect: ok({ x: "'" }) },
  {
    name: "a Windows path in single quotes",
    input: String.raw`x: 'C:\Users\me'`,
    expect: ok({ x: String.raw`C:\Users\me` }),
  },
  {
    name: "a plain Windows path",
    input: String.raw`x: C:\Users\me`,
    expect: ok({ x: String.raw`C:\Users\me` }),
  },

  // Quoted keys.
  {
    name: "a double-quoted key",
    input: '"a b": 1',
    expect: ok({ "a b": 1 }),
    recipe: { expect: err('"a b"'), reason: RECIPE_BARE_KEYS },
  },
  {
    name: "a single-quoted key",
    input: "'it''s': 1",
    expect: ok({ "it's": 1 }),
    recipe: { expect: err("'it''s'"), reason: RECIPE_BARE_KEYS },
  },
  {
    name: "an escape in a key",
    input: String.raw`"\x41": 1`,
    expect: ok({ A: 1 }),
    recipe: { expect: err('"'), reason: RECIPE_BARE_KEYS },
  },
  {
    name: "an unknown escape in a key",
    input: String.raw`"\q": 1`,
    expect: err("\\q"),
    recipe: { expect: err('"'), reason: RECIPE_BARE_KEYS },
  },

  // Colons.
  { name: "key:#comment", input: "x:#note", expect: ok({ x: {} }), differsFromYaml: "colonComment" },
  { name: "key:value", input: "x:value", expect: err("value") },
  { name: "colon-space inside a value", input: "x: echo a: b", expect: err(": b") },
  { name: "a trailing colon", input: "x: ends with:", expect: errAfter("ends with") },
  { name: "a port pair", input: "x: 8080:80", expect: ok({ x: "8080:80" }) },
  {
    name: "a URL",
    input: "x: http://localhost:8080/a?b=1#c",
    expect: ok({ x: "http://localhost:8080/a?b=1#c" }),
  },
  { name: "a leading colon without a space", input: "x: :host", expect: ok({ x: ":host" }) },
  {
    name: "variable expansions",
    input: "x: ${VAR}\ny: ${VAR:-default}",
    expect: ok({ x: "${VAR}", y: "${VAR:-default}" }),
  },

  // Leading indicators.
  ...["- a", "? a", ": a", "@admin", "`date`", "%TAG", ",a", "]a", "}a", "*/5 * * * *", "*ref", "!tag"].map(
    (value): DialectCase => ({ name: `a leading ${value}`, input: `x: ${value}`, expect: errAfter("x: ") }),
  ),
  {
    name: "an anchor and its alias",
    input: "a: &port 8080\nb: *port",
    expect: errAfter("a: "),
    landofile: {
      expect: ok({ a: 8080, b: 8080 }),
      reason: "Only the Landofile reads YAML anchors and aliases.",
    },
  },
  {
    name: "an anchor on an empty value",
    input: "a: &empty",
    expect: errAfter("a: "),
    landofile: {
      expect: ok({ a: {} }),
      reason: "Only the Landofile reads YAML anchors and aliases.",
      differsFromYaml: "emptyValue",
    },
  },

  // Flow sequences.
  { name: "plain flow items", input: "x: [a, b]", expect: ok({ x: ["a", "b"] }), ...configJsonError },
  { name: "JSON flow items", input: 'x: ["a", 1, true, null]', expect: ok({ x: ["a", 1, true, null] }) },
  {
    name: "an unpaired surrogate escape in a JSON flow item",
    input: String.raw`x: ["\uD800"]`,
    expect: err("\\uD800"),
    config: { expect: ok({ x: ["\uD800"] }), reason: CONFIG_JSON, differsFromYaml: "jsonSurrogate" },
  },
  {
    name: "a JSON flow mapping",
    input: 'x: {"a": 1}',
    expect: err("{"),
    config: { expect: ok({ x: { a: 1 } }), reason: CONFIG_JSON },
  },
  {
    name: "an empty flow mapping",
    input: "x: {}",
    expect: ok({ x: {} }),
    recipe: { expect: err("{"), reason: "recipe.yml has no flow mappings, not even {}." },
  },
  {
    name: "a colon without a space in flow items",
    input: "x: [a:b, 8080:80]",
    expect: ok({ x: ["a:b", "8080:80"] }),
    ...configJsonError,
  },
  { name: "a trailing comma", input: "x: [a, ]", expect: ok({ x: ["a"] }), ...configJsonError },
  {
    name: "typed-looking flow items",
    input: "x: [1e3, 0x1F]",
    expect: err("1e3"),
    ...configJsonError,
  },
  {
    name: "an opening brace inside a flow item",
    input: "x: [a, b{c]",
    expect: err("{c"),
    ...configJsonError,
  },
  { name: "a closing brace inside a flow item", input: "x: [a}b]", expect: err("}b"), ...configJsonError },
  { name: "an opening bracket inside a flow item", input: "x: [a[b]", expect: err("[b"), ...configJsonError },
  {
    name: "a flow mapping inside a flow sequence",
    input: "x: [a: b]",
    expect: err(": b"),
    ...configJsonError,
  },
  { name: "a comment inside a flow sequence", input: "x: [a #b]", expect: err("["), ...configJsonError },
  { name: "a block sequence nested on one line", input: "x:\n  - - y", expect: err("- y") },

  // Block scalars.
  {
    name: "a literal block scalar",
    input: "x: |\n  a\n  b\n",
    expect: ok({ x: "a\nb\n" }),
    ...NO_BLOCK_SCALARS,
  },
  {
    name: "a stripped folded block scalar",
    input: "x: >-\n  a\n  b\n",
    expect: ok({ x: "a b" }),
    config: { expect: err(">"), reason: "config.yml has no block scalars." },
    recipe: { expect: err(">"), reason: "recipe.yml has no block scalars." },
  },
  {
    name: "a kept literal block scalar",
    input: "x: |+\n  a\n\n",
    expect: ok({ x: "a\n\n" }),
    ...NO_BLOCK_SCALARS,
  },
  { name: "a block scalar indentation indicator", input: "x: |2\n   a\n", expect: err("|2") },

  // Duplicate keys.
  { name: "a repeated top-level key", input: "x: 1\nx: 2", expect: err("x: 2") },
  { name: "a repeated nested key", input: "a:\n  x: 1\n  x: 2", expect: err("x: 2") },
  {
    name: "a key repeated after a sequence entry's first key",
    input: "s:\n  - x: 1\n    x: 2",
    expect: err("x: 2"),
  },
  {
    name: "a key repeated within a sequence entry's later keys",
    input: "s:\n  - y: 0\n    x: 1\n    x: 2",
    expect: err("x: 2"),
  },
  {
    name: "a plain key repeating a quoted key",
    input: '"x": 1\nx: 2',
    expect: err("x: 2"),
    recipe: { expect: err('"x"'), reason: RECIPE_BARE_KEYS },
  },
  {
    name: "a quoted key repeating a plain key",
    input: "x: 1\n'x': 2",
    expect: err("'x'"),
    recipe: { expect: err("'x'"), reason: `${RECIPE_BARE_KEYS} It refuses the quoted key itself.` },
  },

  // Comments.
  { name: "a trailing comment", input: "x: a # note", expect: ok({ x: "a" }) },
  { name: "a hash without a preceding space", input: "x: a#b", expect: ok({ x: "a#b" }) },
  { name: "whole-line comments", input: "# lead\nx: 1 # trail\n# end", expect: ok({ x: 1 }) },
  { name: "a hash inside double quotes", input: 'x: "a # b" # note', expect: ok({ x: "a # b" }) },
  {
    name: "a hash inside single quotes",
    input: "x: 'it''s # here' # note",
    expect: ok({ x: "it's # here" }),
  },

  // Line endings and byte order marks.
  ...["\r", "\u2028", "\u2029"].flatMap((ch) =>
    ["x: a", 'x: "a', "# a"].map((prefix) => ({
      name: `unsupported line break ${ch.charCodeAt(0)} after ${prefix}`,
      input: `# first\r\n${prefix}${ch}b${prefix.includes('"') ? '"' : ""}`,
      expect: err(`${ch}b`),
    })),
  ),
  { name: "CRLF line endings", input: 'a: 1\r\nb: "two"\r\n', expect: ok({ a: 1, b: "two" }) },
  { name: "an error on a CRLF line", input: 'a: 1\r\nb: "\\q"\r\n', expect: err("\\q") },
  {
    name: "a block scalar with CRLF line endings",
    input: "x: |\r\n  a\r\n  b\r\n",
    expect: ok({ x: "a\nb\n" }),
    ...NO_BLOCK_SCALARS,
  },
  { name: "a UTF-8 BOM", input: "\uFEFFx: 1", expect: ok({ x: 1 }) },
  { name: "an error after a UTF-8 BOM", input: '\uFEFFx: "\\q"', expect: err("\\q") },

  // Non-breaking spaces.
  {
    name: "an NBSP after a colon",
    input: "x:\u00a0b",
    expect: ok({ x: "b" }),
    differsFromYaml: "unicodeSpace",
  },
  {
    name: "an NBSP before a value",
    input: "x: \u00a0b",
    expect: ok({ x: "b" }),
    differsFromYaml: "unicodeSpace",
  },
  { name: "an NBSP inside a value", input: "x: a\u00a0b", expect: ok({ x: "a\u00a0b" }) },

  // Keys.
  {
    name: "an unquoted npm scope key",
    input: "@scope/name: 1",
    expect: err("@"),
    landofile: {
      expect: ok({ "@scope/name": 1 }),
      reason: "The Landofile reads package-map keys such as @angular/cli unquoted.",
      differsFromYaml: "scopedKey",
    },
  },
  { name: "a key with a leading zero", input: "007: a", expect: err("007") },
  { name: "a capitalized boolean key", input: "True: a", expect: err("True") },
  { name: "a hex key", input: "0x1F: a", expect: err("0x1F") },
  { name: "a tilde key", input: "~: a", expect: err("~") },
  { name: "a decimal key YAML respells", input: "1.0: a", expect: err("1.0") },
  {
    name: "a quoted key with a leading zero",
    input: '"007": a',
    expect: ok({ "007": "a" }),
    recipe: { expect: err('"007"'), reason: RECIPE_BARE_KEYS },
  },
  { name: "a boolean-looking key", input: "true: a", expect: ok({ true: "a" }) },
  { name: "a decimal key", input: "80: a", expect: ok({ 80: "a" }) },

  // Sequence entries.
  { name: "a numeric key in a sequence entry", input: "s:\n  - 1: x", expect: ok({ s: [{ 1: "x" }] }) },
  { name: "a YAML-typed first key in a sequence entry", input: "s:\n  - Null: x", expect: err("Null") },
  {
    name: "a YAML-typed later key in a sequence entry",
    input: "s:\n  - y: 1\n    1e3: x",
    expect: err("1e3"),
  },
  {
    name: "an empty value in a sequence entry",
    input: "s:\n  - e:\n    f: 1",
    expect: ok({ s: [{ e: {}, f: 1 }] }),
    differsFromYaml: "emptyValue",
  },
  {
    name: "a port pair and key:#comment in sequence entries",
    input: "s:\n  - 8080:80\n  - a:#c",
    expect: ok({ s: ["8080:80", { a: {} }] }),
    differsFromYaml: "colonComment",
  },

  // Tabs.
  { name: "a tab after a colon", input: "x:\ta", expect: ok({ x: "a" }), ...tabsRefusedOn(1) },
  {
    name: "a tab in indentation",
    input: "a:\n\tb: 1",
    expect: err("\t"),
    ...tabsRefusedOn(2),
  },
  { name: "a tab before a comment", input: "a: 1\n\t# note", expect: ok({ a: 1 }), ...tabsRefusedOn(2) },
];

const expectationFor = (
  dialectCase: DialectCase,
  reader: Reader,
): { readonly expect: Expected; readonly differsFromYaml: YamlDifference | undefined } => {
  const own = dialectCase[reader];
  return own === undefined
    ? { expect: dialectCase.expect, differsFromYaml: dialectCase.differsFromYaml }
    : { expect: own.expect, differsFromYaml: own.differsFromYaml };
};

describe("restricted YAML readers", () => {
  test.each(
    CASES.flatMap((dialectCase) => READERS.map((reader) => [dialectCase.name, reader, dialectCase] as const)),
  )("%s: %s", (_name, reader, dialectCase) => {
    // Given
    const { expect: expected, differsFromYaml } = expectationFor(dialectCase, reader);
    const outcome = resolveExpected(expected, dialectCase.input);
    // When
    const actual = read[reader](dialectCase.input);
    // Then
    expect(actual).toEqual(outcome);
    expect(sameValue(actual, outcome)).toBe(true);
    if (!("ok" in outcome)) return;
    const yaml = readYaml(dialectCase.input);
    if (differsFromYaml === undefined) {
      expect(yaml).toEqual(outcome);
      expect(sameValue(yaml, outcome)).toBe(true);
    } else {
      // A recorded difference must still be one, so the record cannot go stale.
      expect("ok" in yaml && sameValue(yaml.ok, outcome.ok), YAML_DIFFERENCES[differsFromYaml]).toBe(false);
    }
  });

  test("every recorded YAML difference is cited by a case", () => {
    const cited = new Set(
      CASES.flatMap((dialectCase) => [
        dialectCase.differsFromYaml,
        ...READERS.map((reader) => dialectCase[reader]?.differsFromYaml),
      ]),
    );
    expect(
      Object.keys(YAML_DIFFERENCES).filter((difference) => !cited.has(difference as YamlDifference)),
    ).toEqual([]);
  });
});

describe("Bun.YAML as the YAML 1.2 reference", () => {
  test.each([
    ["True", true],
    ["~", null],
    ["1e3", 1000],
    ["0x1F", 31],
    ["yes", "yes"],
    [".inf", Number.POSITIVE_INFINITY],
    ["", null],
    // A deviation: the YAML 1.2 core schema reads a signed hex as text (bunSignedRadix).
    ["-0x1F", -31],
  ] as const)("reads plain %p as %p", (spelling, value) => {
    expect(sameValue(Bun.YAML.parse(`x: ${spelling}`), { x: value })).toBe(true);
  });
});
