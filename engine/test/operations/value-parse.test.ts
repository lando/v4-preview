import { expect, test } from "bun:test";
import { Result } from "effect";
import { parseTypedValue } from "../../src/config-write/value-parse";
import { parseConfigValue } from "../../src/config-write/write-core";

const parse = (raw: string) => parseTypedValue(raw, "yaml");

const failureMessage = (raw: string): string => {
  const result = parse(raw);
  if (!Result.isFailure(result)) throw new Error(`expected a ValueParseFailure for ${JSON.stringify(raw)}`);
  return result.failure.message;
};

test.each([
  ["~", null],
  ['"line\\nnext"', "line\nnext"],
  ["'it''s text'", "it's text"],
  ["null", null],
  ["false", false],
])("parses YAML 1.2 scalars for %s", (raw, expected) => {
  // Given: CLI YAML scalar text.
  // When
  const result = parse(raw);
  // Then
  expect(result).toEqual(Result.succeed(expected));
});

test.each([
  ["[:node-install-run, dev]", [":node-install-run", "dev"]],
  [
    "{kind: http, url: http://localhost:3000/api/hello, retries: 30}",
    { kind: "http", url: "http://localhost:3000/api/hello", retries: 30 },
  ],
  ["- [a, b]\n- c", [["a", "b"], "c"]],
])("parses a YAML document with unquoted plain scalars for %s", (raw, expected) => {
  // Given: CLI YAML that is a flow or block document rather than JSON.
  // When
  const result = parse(raw);
  // Then
  expect(result).toEqual(Result.succeed(expected));
});

test("rejects non-finite decimal YAML numbers", () => {
  // Given
  const raw = "9".repeat(400);
  // When
  const result = parse(raw);
  // Then
  expect(Result.isFailure(result)).toBe(true);
});

test("rejects a non-finite number nested in a collection without naming it", () => {
  // Given: a flow list whose entry parses to a non-finite number.
  // When
  const message = failureMessage("[1, .inf]");
  // Then
  expect(message).toBe("The value contains a number that is not finite, which a config file cannot store.");
});

test.each([["---\n[a]"], ["[a]\n---\n[b]"], ["[a]\n..."], ["[a]\r---\r[b]"], ["\uFEFF---\n[a]"]])(
  "rejects a document marker for %s",
  (raw) => {
    // Given: a `---` or `...` line, by CR or LF and after a byte-order mark, which is always a marker.
    // When
    const message = failureMessage(raw);
    // Then
    expect(message).toContain("without `---` or `...` markers");
  },
);

test.each([
  ["{msg: don't panic, x: !reset}"],
  ["a: 1\n!!str b: 2"],
  ["&a !!str x"],
  ["!override [a, b]"],
  ["a: !load other.yml"],
  ["[a, !!int '42']"],
])("rejects a YAML tag for %s", (raw) => {
  // Given: a tag Bun.YAML drops without applying it, so the stored value would differ.
  // When
  const message = failureMessage(raw);
  // Then
  expect(message).toContain("cannot carry a YAML tag");
});

test.each([
  ["[echo, hi!]", ["echo", "hi!"]],
  ['{msg: "don\'t !reset"}', { msg: "don't !reset" }],
  ['"hi!"', "hi!"],
  ["run: |\n  echo: !important\n", { run: "echo: !important\n" }],
  ["{msg: don't panic}", { msg: "don't panic" }],
  ["[a, b]", ["a", "b"]],
  [
    "{kind: http, url: http://localhost:3000/api/hello}",
    { kind: "http", url: "http://localhost:3000/api/hello" },
  ],
])("keeps a ! that is text rather than a tag for %s", (raw, expected) => {
  // Given: the ! is inside a plain, quoted, or block scalar, so it changes nothing.
  // When
  const result = parse(raw);
  // Then
  expect(result).toEqual(Result.succeed(expected));
});

test("keeps a private-use character a YAML escape produced", () => {
  // Given: the sentinel the tag check substitutes must not collide with a decoded value.
  const raw = '["\\uE000", "!"]';
  // When
  const result = parse(raw);
  // Then
  expect(result).toEqual(Result.succeed(["\uE000", "!"]));
});

test("rejects malformed YAML with a fixed message", () => {
  // Given
  const raw = "{a: 1";
  // When
  const message = failureMessage(raw);
  // Then
  expect(message).toBe("The value is not valid YAML.");
});

test.each([["[s3cr3t-T0KEN, .inf]"], ["[s3cr3t-T0KEN, !reset]"], ["{s3cr3t-T0KEN: 1"]])(
  "never echoes the value in a failure for %s",
  (raw) => {
    // Given: a value carrying a token that must not reach a message or a public error field.
    const token = "s3cr3t-T0KEN";
    const message = failureMessage(raw);
    const error = parseConfigValue(raw, "yaml", "/tmp/.lando.yml");
    // When
    const publicFields = Result.isFailure(error) ? JSON.stringify(error.failure) : "";
    // Then
    expect(message).not.toContain(token);
    expect(publicFields).not.toContain(token);
    expect(Result.isFailure(error)).toBe(true);
  },
);

test("reports a failure instead of throwing for input too deep to parse", () => {
  // Given: nesting past the parser's and the value walk's recursion limit.
  const raw = `${"[".repeat(50_000)}${"]".repeat(50_000)}`;
  // When
  const message = failureMessage(raw);
  // Then
  expect(message).toContain("too deeply nested");
});
