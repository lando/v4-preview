import { expect, test } from "bun:test";
import { evaluateTemplateEither, parseExpressionEither } from "@lando/sdk/expressions";
import { Result } from "effect";
import { templateSource } from "../src/expression-source.ts";

const parse = (text: string) => {
  const parsed = parseExpressionEither(text, { filePath: "test.yml" });
  if (Result.isFailure(parsed)) throw parsed.failure;
  return parsed.success;
};

test.each([
  ["member access on a call", "{{ url.parse(services.web.url).hostname }}"],
  ["index access on a call", '{{ url.parse(services.web.url)["hostname"] }}'],
  ["access on a grouped path", "{{ (vars.site).hostname }}"],
  ["access on a grouped conditional", "{{ (vars.a ? vars.b : vars.c).name }}"],
])("prints %s as authored", (_name, text) => {
  expect(templateSource(parse(text))).toBe(text);
});

test("round-trips exact comment text beside an active interpolation", () => {
  const template = parse("before {{#  note  #}}{{ app.name }}");
  expect(template.segments.map((segment) => segment.kind)).toEqual([
    "LiteralSegment",
    "CommentSegment",
    "InterpolationSegment",
  ]);
  expect(parse(templateSource(template))).toEqual(template);
});

test.each([
  ["(app.name ? true : false) ? 'x' : 'y'", "y"],
  ["true ? (false ? 'x' : 'y') : (true ? 'a' : 'b')", "y"],
  ["false ? (false ? 'x' : 'y') : (true ? 'a' : 'b')", "a"],
  ["!((false ? true : false) ? true : false)", true],
  ["(false || true) && ((false ? true : false) ? 1 : 2) >= 2", true],
  ["((false ? true : false) ? 'x' : 'yy') | length", 2],
  ["'yy' == ((false ? true : false) ? 'x' : ' yy ' | trim)", true],
  ["((false ? true : false) ? {k: 'x'} : {k: 'y'}).k", "y"],
  ["['x', 'y'][(false ? true : false) ? 0 : 1]", "y"],
  ["{k: (false ? true : false) ? 'x' : 'y'}", { k: "y" }],
] as const)("round-trips the AST and value of %s", (source, expected) => {
  const original = parse(`{{ ${source} }}`);
  const printed = parse(templateSource(original));
  const value = Result.getOrThrow(evaluateTemplateEither(printed, { app: { name: "" } }));
  expect({ template: printed, value }).toEqual({ template: original, value: expected });
});

test.each(["\b", "\f", "\x07", '"', "\n", "\\"])("round-trips expression string %j", (value) => {
  const original = parse(`{{ ${JSON.stringify(value)} }}`);
  expect(Result.getOrThrow(evaluateTemplateEither(parse(templateSource(original)), {}))).toBe(value);
});
test.each([
  ["0.0000001", 1e-7],
  ["1000000000000000000000", 1e21],
  ["-0", -0],
] as const)("round-trips expression decimal %s", (source, value) => {
  const original = parse(`{{ ${source} }}`);
  expect(
    Object.is(Result.getOrThrow(evaluateTemplateEither(parse(templateSource(original)), {})), value),
  ).toBe(true);
});

test.each(["1000000000000000000000", "-0"])("round-trips decimal path index %s", (index) => {
  const original = parse(`{{ vars.items[${index}] }}`);
  expect(parse(templateSource(original))).toEqual(original);
});
