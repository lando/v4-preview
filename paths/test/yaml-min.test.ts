import { describe, expect, test } from "bun:test";

import { MinimalYamlError, parseMinimalYaml, parseScalar } from "../src/yaml-min.ts";

describe("parseScalar", () => {
  test("parses an inline flow array into a real array", () => {
    expect(parseScalar("[1,2]")).toEqual([1, 2]);
  });

  test("parses an inline flow object into a real object", () => {
    expect(parseScalar('{"a":1}')).toEqual({ a: 1 });
  });

  test("locates both keys when reading a standalone multiline JSON scalar", () => {
    expect(() => parseScalar('{"a":1,\n "a":2}', { line: 4, column: 6 })).toThrow(
      expect.objectContaining({ first: { line: 4, column: 7 }, repeated: { line: 5, column: 2 } }),
    );
  });

  test("still rejects a flow-looking value that is not valid JSON", () => {
    expect(() => parseScalar("[this is not valid yaml subset")).toThrow(
      expect.objectContaining({ constructor: MinimalYamlError, line: undefined, column: undefined }),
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
    ["steps:\n  -   cmd: secret-first\n    cmd: secret-last", "cmd", [2, 7], [3, 5]],
    [
      'userDataRoot: /chosen\nhostEvents:\n  before-start:\n    -   cmd: {"value":"secret-first # literal"} # comment\n        cmd: secret-last',
      "cmd",
      [4, 9],
      [5, 9],
    ],
    ["steps:\n  - cmd: ok\n    x: secret-first\n    x: secret-last", "x", [3, 5], [4, 5]],
    ['steps:\n  -   cmd:   [{"x":1,"\\u0078":2}]', "x", [2, 16], [2, 22]],
    ['steps:\n  -   [{"x":1,"x":2}]', "x", [2, 9], [2, 15]],
    ['meta:  {"a":{"x":1,"x":2}}', "x", [1, 14], [1, 20]],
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

  test("scopes key identity to one mapping and ignores punctuation inside JSON strings", () => {
    expect(
      parseMinimalYaml('a:\n  role: A\nb:\n  role: B\nitems: [{"role":"{\\"x\\":1}"},{"role":"B"}]'),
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
    expect(parse).toThrow("Unsupported YAML value at line 3, column 14");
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

  test("round-trips a config value written as an inline flow object", () => {
    expect(parseMinimalYaml('meta: {"a":1}')).toEqual({ meta: { a: 1 } });
  });

  test("keeps a hash that sits inside a double-quoted command", () => {
    expect(parseMinimalYaml('cmd: "echo a #b"')).toEqual({ cmd: "echo a #b" });
  });

  test("preserves quoted hashes in flow values before a trailing comment", () => {
    // Given
    const yaml = 'appEnv: {"MESSAGE":"ready # now"} # comment\nplugins: ["a # b"] # comment';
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
    expect(parseScalar('"echo \\"hi\\""')).toBe('echo "hi"');
    expect(parseMinimalYaml('cmd: "foo \\"bar\\" # inside" # c')).toEqual({ cmd: 'foo "bar" # inside' });
  });

  test("unescapes doubled apostrophes inside a single-quoted value", () => {
    expect(parseScalar("'Bob''s laptop'")).toBe("Bob's laptop");
  });

  test("rejects an unterminated quoted value", () => {
    expect(() => parseMinimalYaml('cmd: "echo a #b')).toThrow(MinimalYamlError);
  });
});

test.each(["|", ">", "|2", ">-2"])("rejects block scalar header %s before reading its body", (header) => {
  expect(() => parseMinimalYaml(`notes: ${header}\n  userDataRoot: /fake`)).toThrow(
    expect.objectContaining({ message: "Block scalars are not supported in config.yml at line 1, column 8" }),
  );
});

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
