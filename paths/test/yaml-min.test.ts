import { describe, expect, test } from "bun:test";

import { MinimalYamlError, parseMinimalYaml } from "../src/yaml-min.ts";

describe("config flow values", () => {
  test("parses an inline flow array into a real array", () => {
    expect(parseMinimalYaml("items: [1,2]")).toEqual({ items: [1, 2] });
  });

  test("reads a populated flow mapping", () => {
    expect(parseMinimalYaml('meta: {"a":"b", c: [1, {d: false}]}')).toEqual({
      meta: { a: "b", c: [1, { d: false }] },
    });
  });

  test("rejects an unquoted expression without exposing its contents", () => {
    const parse = () => parseMinimalYaml("meta: {{ private-value }}");
    expect(parse).toThrow(
      expect.objectContaining({
        message: expect.not.stringContaining("private-value"),
        column: 7,
        remediation: expect.stringContaining('"{{ name }}"'),
      }),
    );
    expect(parse).toThrow(
      expect.objectContaining({ remediation: expect.not.stringContaining("private-value") }),
    );
  });

  test("rejects an unterminated sequence", () => {
    expect(() => parseMinimalYaml("items: [this is not valid yaml subset")).toThrow(
      expect.objectContaining({ constructor: MinimalYamlError, line: 1, column: 8 }),
    );
  });
});

describe("parseMinimalYaml", () => {
  test.each([
    ["key:value", 1, 5],
    ["outer:\n  key:value", 2, 7],
    ["steps:\n  - cmd: ok\n    key:value", 3, 9],
  ] as const)("rejects a compact mapping %s", (yaml, line, column) => {
    expect(() => parseMinimalYaml(yaml)).toThrow(
      `Add a space after ':' in a YAML mapping at line ${line}, column ${column}`,
    );
  });

  test("accepts empty mapping values with and without a comment", () => {
    expect(
      parseMinimalYaml(
        "first:\nsecond: # comment\nthird:# comment\nsteps:\n  - cmd: ok\n    empty:# comment\n  -   vacant:# comment\n  - 8080:80",
      ),
    ).toEqual({
      first: {},
      second: {},
      third: {},
      steps: [{ cmd: "ok", empty: {} }, { vacant: {} }, "8080:80"],
    });
  });

  test.each([
    ['# settings\r\n\r\na:\r\n  role: secret-first\r\n  "role": secret-last', "role", [4, 3], [5, 3]],
    ["steps:\n  -   cmd: secret-first\n      cmd: secret-last", "cmd", [2, 7], [3, 7]],
    [
      'userDataRoot: /chosen\nhostEvents:\n  before-start:\n    -   cmd: "secret-first # literal" # comment\n        cmd: secret-last',
      "cmd",
      [4, 9],
      [5, 9],
    ],
    ["steps:\n  - cmd: ok\n    x: secret-first\n    x: secret-last", "x", [3, 5], [4, 5]],
    ['steps:\n  -   cmd:\n        x: 1\n        "\\u0078": 2', "x", [3, 9], [4, 9]],
  ] as const)("rejects repeated explicit keys in %s", (yaml, key, first, repeated) => {
    expect(() => parseMinimalYaml(yaml)).toThrow(
      expect.objectContaining({
        key,
        line: repeated[0],
        column: repeated[1],
        first: { line: first[0], column: first[1] },
        repeated: { line: repeated[0], column: repeated[1] },
        message: expect.not.stringContaining("secret-"),
      }),
    );
  });

  test("parses distinct list item keys aligned with a padded first key", () => {
    expect(parseMinimalYaml("steps:\n  -   cmd: echo hi\n      shell: bash")).toEqual({
      steps: [{ cmd: "echo hi", shell: "bash" }],
    });
  });

  test("rejects list item keys at an unrelated indentation", () => {
    expect(() => parseMinimalYaml("steps:\n  -   cmd: echo hi\n     cmd: echo there")).toThrow(
      expect.objectContaining({ constructor: MinimalYamlError }),
    );
  });

  test("rejects a continuation aligned to the marker rather than its padded first field", () => {
    expect(() => parseMinimalYaml("steps:\n  -   cmd: echo hi\n    shell: bash")).toThrow(
      "Malformed YAML indentation at line 3, column 5",
    );
  });

  test("reads a nested list-entry field with a next-line flow list", () => {
    expect(
      parseMinimalYaml('steps:\n  -   options:\n        flags:\n          ["a","b"]\n      name: first'),
    ).toEqual({
      steps: [{ options: { flags: ["a", "b"] }, name: "first" }],
    });
  });

  test("limits input bytes before parsing and includes flow collections in the depth limit", () => {
    expect(() => parseMinimalYaml(`#${"é".repeat(524288)}`)).toThrow(
      "config.yml exceeds the maximum input size: 1048577 bytes > 1048576 bytes",
    );
    expect(() => parseMinimalYaml(`x: ${"[".repeat(64)}${"]".repeat(64)}`)).toThrow(
      "config.yml nesting depth exceeds the maximum depth of 64 at line 1, column 67",
    );
  });

  test("scopes key identity to one mapping and ignores punctuation inside strings", () => {
    expect(
      parseMinimalYaml('a:\n  role: A\nb:\n  role: B\nitems:\n  - role: "{\\"x\\":1}"\n  - role: B'),
    ).toEqual({
      a: { role: "A" },
      b: { role: "B" },
      items: [{ role: '{"x":1}' }, { role: "B" }],
    });
  });

  test("reports a location without rejected bytes when a flow value is malformed", () => {
    // Given a secret in an unterminated flow collection.
    const yaml = "tracing:\n  otlp:\n    headers: [opaque-canary-parser\n";
    // When parsing the document.
    const parse = () => parseMinimalYaml(yaml);
    // Then only the category and source location are exposed.
    expect(parse).toThrow("Unclosed inline list at line 3, column 14");
    try {
      parse();
    } catch (error) {
      if (!(error instanceof MinimalYamlError)) throw error;
      expect(error).toMatchObject({ line: 3, column: 14 });
      expect(String(error)).not.toContain("opaque-canary-parser");
    }
  });
  test("round-trips a config value written as an inline flow array", () => {
    expect(parseMinimalYaml('plugins: ["foo","bar"]')).toEqual({ plugins: ["foo", "bar"] });
  });

  test("reads an empty flow mapping", () => {
    expect(parseMinimalYaml("meta: {}")).toEqual({ meta: {} });
  });

  test("keeps a hash that sits inside a double-quoted command", () => {
    expect(parseMinimalYaml('cmd: "echo a #b"')).toEqual({ cmd: "echo a #b" });
  });

  test("preserves quoted hashes in flow values before a trailing comment", () => {
    // Given
    const yaml = 'appEnv:\n  MESSAGE: "ready # now" # comment\nplugins: ["a # b"] # comment';
    // When
    const config = parseMinimalYaml(yaml);
    // Then
    expect(config).toEqual({ appEnv: { MESSAGE: "ready # now" }, plugins: ["a # b"] });
  });

  test("keeps a hash that sits inside a single-quoted command", () => {
    expect(parseMinimalYaml("cmd: 'echo a #b'")).toEqual({ cmd: "echo a #b" });
  });

  test("still strips a real comment after a quoted hash", () => {
    expect(parseMinimalYaml('cmd: "echo a #b" # trailing')).toEqual({ cmd: "echo a #b" });
  });

  test("strips an unquoted trailing comment", () => {
    expect(parseMinimalYaml("cmd: echo hello # comment")).toEqual({ cmd: "echo hello" });
  });

  test("does not treat an apostrophe in an unquoted value as a quote", () => {
    expect(parseMinimalYaml("a: Bob's laptop # note")).toEqual({ a: "Bob's laptop" });
  });

  test("keeps a hash that is not preceded by whitespace", () => {
    expect(parseMinimalYaml("cmd: x#y")).toEqual({ cmd: "x#y" });
  });

  test.each(["\u00a0", "\u3000"])("keeps a hash after non-YAML whitespace %j", (separator) => {
    const value = `word${separator}#42`;
    expect(parseMinimalYaml(`cmd: ${value} # comment`)).toEqual({ cmd: value });
  });

  test("keeps a URL fragment and strips the trailing comment", () => {
    expect(parseMinimalYaml("url: http://h/#frag # c")).toEqual({ url: "http://h/#frag" });
  });

  test("unescapes backslash quotes inside a double-quoted value", () => {
    expect(parseMinimalYaml('cmd: "echo \\"hi\\""')).toEqual({ cmd: 'echo "hi"' });
    expect(parseMinimalYaml('cmd: "foo \\"bar\\" # inside" # c')).toEqual({ cmd: 'foo "bar" # inside' });
  });

  test("unescapes doubled apostrophes inside a single-quoted value", () => {
    expect(parseMinimalYaml("name: 'Bob''s laptop'")).toEqual({ name: "Bob's laptop" });
  });

  test("rejects an unterminated quoted value", () => {
    expect(() => parseMinimalYaml('cmd: "echo a #b')).toThrow(MinimalYamlError);
  });
});

test.each(["|2", ">-2"])(
  "rejects block scalar indentation indicator %s before reading its body",
  (header) => {
    expect(() => parseMinimalYaml(`notes: ${header}\n  userDataRoot: /fake`)).toThrow(
      expect.objectContaining({
        constructor: MinimalYamlError,
        line: 1,
        column: 8,
        remediation: expect.stringContaining("indentation digit"),
      }),
    );
  },
);

test("decodes YAML escapes in quoted keys and values", () => {
  expect(
    parseMinimalYaml(String.raw`"\x61": "\N\a"
'Bob''s key': 'plain'`),
  ).toEqual({ a: "\u0085\x07", "Bob's key": "plain" });
});

test.each([
  [String.raw`"bad\q": value`, "Invalid YAML escape or Unicode code point at line 1, column 5"],
  [String.raw`cmd: "bad\q"`, "Invalid YAML escape or Unicode code point at line 1, column 10"],
  [
    "cmd: secret: private",
    "YAML reads this colon as a nested mapping indicator, not a plain scalar at line 1, column 12",
  ],
  [
    "items:\n  - - x",
    "YAML reads this indicator as a sequence entry, not a plain scalar at line 2, column 5",
  ],
  ["cmd: value\n  extra: private", "Malformed YAML indentation at line 2, column 3"],
] as const)("rejects malformed config scalar or indentation: %s", (yaml, message) => {
  expect(() => parseMinimalYaml(yaml)).toThrow(expect.objectContaining({ message }));
});
