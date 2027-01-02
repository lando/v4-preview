import { expect, test } from "bun:test";
import { Effect, Result } from "effect";
import { parseBatchInput } from "../../src/config-write/batch-input.ts";

const parse = (input: string) => Effect.runSync(Effect.result(parseBatchInput(input, "fixture.yml")));

test("JSON and YAML preserve input order and typed literals", () => {
  const expected = [
    { key: "10", value: null },
    { key: "2", value: [true, "true", 5] },
    { key: "note", value: "!" },
  ];
  for (const source of [
    '{"10":null,"2":[true,"true",5],"note":"!"}',
    '"10": null\n"2": [true, "true", 5]\nnote: "!"',
  ])
    expect(parse(source)).toMatchObject({ _tag: "Success", success: expected });
});

test("unquoted YAML 1.2 strings retain their type", () => {
  expect(parse("x-note: yes")).toMatchObject({ success: [{ key: "x-note", value: "yes" }] });
});

test.each([
  "%YAML 1.1\n---\nx-note: yes",
  'x: ["\\u0000"]',
  'x: {"name\\u0000": 1}',
  '"x\\u0000": 1',
  "",
  "{}",
  "[]",
  "a: 1\n---\nb: 2",
  "x: .inf",
  "x: 1234567890123456789",
  "x: .nan",
  "x: !reset null",
  "x: !!str test",
  "x: &input 1\ny: *input",
  "x: *missing",
  "x: [!!int 12]",
  "x: {1: true}",
  "x: 1\n'x': 2",
  '{"x":1,"x":2}',
  'x: {"name":1, "name":2}',
  "x: [",
  "x: \0",
  `x: ${"[".repeat(66)}${"]".repeat(66)}`,
  `x: ${"v".repeat(1_048_576)}`,
  Array.from({ length: 129 }, (_, i) => `x-${i}: v`).join("\n"),
])("rejects malformed, ambiguous or oversized input #%#", (source) => {
  expect(Result.isFailure(parse(source))).toBe(true);
});

test("parser errors never copy input into the report", () => {
  const result = parse("private-selector: [private-content");
  expect(Result.isFailure(result)).toBe(true);
  expect(JSON.stringify(result)).not.toContain("private");
});
