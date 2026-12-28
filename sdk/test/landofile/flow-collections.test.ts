import { describe, expect, test } from "bun:test";
import { parseLandofile, parseLegacyLandofile } from "@lando/sdk/landofile";
import { Effect, Result } from "effect";

const file = "/app/.lando.yml";
const parse = (content: string) =>
  Effect.runSync(Effect.result(parseLandofile({ file, content, cwd: "/app" })));
const nested = [
  "[{a: 1, b: 2}, {c: 3}]",
  "{a: [1, 2]}",
  "[{a: [1, 2], b: [3, 4]}]",
  "[[{a: 1, b: 2}]]",
  '["}, {", {a: 1, b: 2}]',
] as const;

describe("Landofile flow collections", () => {
  test.each([
    ...nested,
    "{ cert: false }",
    "{A: 1, B: \"two\", C: 'it''s', D: plain text, E: null, F: -1.5}",
    "{test: [CMD, true], interval: 5s}",
    "{a: {b: [1, {c: 2}]}}",
    '{"a": 1, \'b c\': 2, "d\\te": 3, "": 4}',
    '{"a":1,"b":[true,{"c":"d"}],"e":{}}',
    '{"a" : 1, b : 2}',
    "{a:[1], b:{c: 2}}",
    "{a: 1,}",
    "{a: 1 , }",
    "{ports: 8080:80, url: http://localhost:3000/x, a:b: c}",
    '{"key: with, {punctuation}": "}, {"}',
    '{a: "x # y", "k # j":"v # w"} # tail',
    '{a: &name "x # y", b: *name}',
    "{a: &inner {b: 1}, c: *inner}",
    "{<<: *base, own: 1}",
    "{<<: [*base, *other], x: 2}",
    '{"<<": 1}',
    '{80: a, true: b, null: c, "007": d}',
    "{a: it's, b: x\"y}",
    "{ }",
  ])("reads %s as YAML 1.2 does", (flow) => {
    for (const content of [
      `base: &base {x: 1, y: [2]}\nother: &other {z: 3}\nvalue: ${flow}\nafter: true\n`,
      `base: &base {x: 1, y: [2]}\nother: &other {z: 3}\nvalue:\n  ${flow}\nafter: true\n`,
      `base: &base {x: 1, y: [2]}\nother: &other {z: 3}\nvalue:\n  - ${flow}\n`,
    ])
      expect<unknown>(Result.getOrThrow(parse(content))).toEqual(Bun.YAML.parse(content));
  });

  test("keeps __proto__ as an own property", () => {
    const result = parse("value: {__proto__: {a: 1}}\n");
    expect(Result.isSuccess(result) && JSON.stringify(result.success)).toBe(
      '{"value":{"__proto__":{"a":1}}}',
    );
  });

  test.each([
    { value: "{{ app.name }}", column: 8, quoted: '"{{ app.name }}"' },
    { value: "{{ app.name }}/web # note", column: 8, quoted: '"{{ app.name }}/web"' },
    { value: "{{ a }}-{{ b }}", column: 8, quoted: '"{{ a }}-{{ b }}"' },
    { value: '{{ env("A") }}', column: 8, quoted: `'{{ env("A") }}'` },
    { value: "{{ a | default('x # y') }}", column: 8, quoted: `"{{ a | default('x # y') }}"` },
    { value: "[{{ a }}/b, c]", column: 9, quoted: '"{{ a }}/b"' },
    { value: "[c, http://{{ f(a, b) }}/d]", column: 12, quoted: '"http://{{ f(a, b) }}/d"' },
    { value: "{a: {{ b }}, c: 1}", column: 12, quoted: '"{{ b }}"' },
    { value: "{a: {b: {{ c }}}}", column: 16, quoted: '"{{ c }}"' },
    { value: "{ {{ a }}: 1 }", column: 10, quoted: '"{{ a }}"' },
  ])("shows how to quote the expression in $value", ({ value, column, quoted }) => {
    const result = parse(`value: ${value}\n`);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "LandofileParseError",
        line: 1,
        column,
        message: expect.stringContaining("{{ }} expression"),
        remediation: `Quote the whole value: ${quoted}`,
      },
    });
    const text: unknown = Bun.YAML.parse(quoted);
    expect(typeof text === "string" && value.includes(text)).toBe(true);
  });

  test("locates a repeated key and its first use", () => {
    expect(parse('value:\n  - {a: 1, b: 2, "a": 3}\n')).toMatchObject({
      _tag: "Failure",
      failure: {
        line: 2,
        column: 18,
        duplicateKey: { first: { line: 2, column: 6 }, repeated: { line: 2, column: 18 } },
      },
    });
  });

  test.each([
    { text: "[a: b]", column: 10, fix: "[{ key: value }]" },
    { text: "[{a: 1}, b: 2]", column: 18, fix: "[{ key: value }]" },
    { text: '["a": b]', column: 12, fix: "[{ key: value }]" },
    { text: "{a, b}", column: 9, fix: "null" },
    { text: "{a: }", column: 12, fix: "null" },
    { text: "{a:1}", column: 9, fix: "space after the colon" },
    { text: "{a: &x }", column: 15, fix: "null" },
    { text: "[&x ]", column: 12, fix: "null" },
    { text: "{two words: 1}", column: 9, fix: "Quote the key" },
    { text: "{? a: 1}", column: 9, fix: "Quote the key" },
    { text: "{&k a: 1}", column: 9, fix: "Quote the key" },
    { text: "{[a]: 1}", column: 9, fix: "Quote the key" },
    { text: "{007: 1}", column: 9, fix: "Quote the key" },
    { text: "{a: True}", column: 12, fix: "true or false" },
    { text: "{a: b: c}", column: 13, fix: "Quote the whole value" },
    { text: "{a: ${B}}", column: 13, fix: "Quote the whole value" },
    { text: "[a,#b]", column: 11, fix: "Quote the whole value" },
    { text: "[a}, b]", column: 10, fix: "Quote the whole value" },
    { text: "{a: !override 1}", column: 12, fix: "indented block" },
    { text: "{a: b #c}", column: 8, fix: "#" },
    { text: '{a: b:"x # y"}', column: 8, fix: "#" },
    { text: "{", column: 8, fix: "line it starts on" },
    { text: "[1, [2,", column: 12, fix: "line it starts on" },
    { text: '{a: "b', column: 8, fix: "line it starts on" },
    { text: "{a: 1,, b: 2}", column: 8, fix: "line 1" },
    { text: "{,}", column: 8, fix: "line 1" },
    { text: "{a: 1} b", column: 8, fix: "line 1" },
    { text: "{a: [1] b}", column: 8, fix: "line 1" },
  ])("refuses $text where it goes wrong", ({ text, column, fix }) => {
    expect(parse(`value: ${text}\n`)).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "LandofileParseError", line: 1, column, remediation: expect.stringContaining(fix) },
    });
  });

  test.each(nested)("legacy mode parses nested flow collections in %s", (text) => {
    // Given
    const content = `value: ${text}\n`;
    // When
    const result = Effect.runSync(parseLegacyLandofile({ mode: "legacy", file, content }));
    // Then
    expect(result.value).toEqual(Bun.YAML.parse(content));
  });

  test.each([
    {
      text: "[[1, 2], [3, 4]]",
      value: [
        [1, 2],
        [3, 4],
      ],
    },
    { text: '["a,b", "{", "}", "[x,y]"]', value: ["a,b", "{", "}", "[x,y]"] },
    { text: "['a,b', '{', '}', '[x,y]']", value: ["a,b", "{", "}", "[x,y]"] },
    { text: '["a\\",{b", "c"]', value: ['a",{b', "c"] },
    { text: "[{}, [1, 2], {}]", value: [{}, [1, 2], {}] },
    { text: '["a}", b]', value: ["a}", "b"] },
  ])("v4 preserves supported flow values in $text", ({ text, value }) => {
    // Given
    const content = `value: ${text}\n`;
    // When
    const result = Effect.runSync(parseLandofile({ file, content, cwd: "/app" }));
    // Then
    expect(result).toEqual({ value });
  });
});
