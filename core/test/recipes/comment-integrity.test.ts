import { expect, test } from "bun:test";
import { RecipeManifestParseError } from "@lando/sdk/errors";
import { Effect, Result } from "effect";
import { parseRecipeYaml } from "../../src/recipes/manifest/parser.ts";

test.each([
  ['value: "echo # hi" # tail', { value: "echo # hi" }],
  ["value: 'it''s # literal' # tail", { value: "it's # literal" }],
  ["value: [\"echo # hi\", 'single # hi'] # tail", { value: ["echo # hi", "single # hi"] }],
  ["value: [a,]", { value: ["a"] }],
  ['value: [["a,b]"], "c,d"]', { value: [["a,b]"], "c,d"] }],
  [String.raw`value: ["a,b", 'c,d', "\x41", plain]`, { value: ["a,b", "c,d", "A", "plain"] }],
  [
    'value:\n  - "echo # hi" # tail\n  - item: "more # text" # tail',
    { value: ["echo # hi", { item: "more # text" }] },
  ],
  [
    "first:\nsecond:#comment\nitems:\n  - cmd: ok\n    empty:#comment\n  -   vacant:#comment\n  - 8080:80",
    { first: {}, second: {}, items: [{ cmd: "ok", empty: {} }, { vacant: {} }, "8080:80"] },
  ],
  ["value: it's fine # tail", { value: "it's fine" }],
  ["value: sh -c 'echo # hi'", { value: "sh -c 'echo" }],
  ['value: "escaped \\" # quote" # tail', { value: 'escaped " # quote' }],
] as const)("preserves recipe YAML lexical integrity: %s", async (content, expected) => {
  // Given / When
  const parsed = await Effect.runPromise(parseRecipeYaml({ source: "recipe.yml", content }));
  // Then
  expect(parsed).toEqual(expected);
});

test.each([
  'value: {key: "echo # hi"}',
  "value: {key: 'it''s # literal'}",
  'value:\n  - {key: "echo # hi"}',
  "value: {}",
  "value: [a",
  "value: [a,,b]",
  "value: [,a]",
  '"quoted": value',
])("retains recipe grammar rejection for %s", async (content) => {
  // Given / When
  const result = await Effect.runPromise(Effect.result(parseRecipeYaml({ source: "recipe.yml", content })));
  // Then
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) expect(result.failure).toBeInstanceOf(RecipeManifestParseError);
});

test.each([
  ["id: first\nid: second", "id", 1, 1, 2, 1],
  ["meta:\n  name: first\n  name: second", "name", 2, 3, 3, 3],
  ["steps:\n  - cmd: first\n    cmd: second", "cmd", 2, 5, 3, 5],
  ["steps:\n  - cmd: ok\n    name: first\n    name: second", "name", 3, 5, 4, 5],
] as const)(
  "rejects duplicate recipe keys in %s",
  async (content, key, firstLine, firstColumn, line, column) => {
    const result = await Effect.runPromise(Effect.result(parseRecipeYaml({ source: "recipe.yml", content })));
    if (!Result.isFailure(result)) throw new Error("Expected duplicate key to fail");
    expect(result.failure).toMatchObject({
      line,
      column,
      message: `Duplicate key "${key}" at line ${line}, column ${column} (first declared at line ${firstLine}, column ${firstColumn}).`,
    });
  },
);

test("allows the same key in distinct recipe mappings", async () => {
  const content = "steps:\n  - cmd: first\n  - cmd: second\nmeta:\n  cmd: third";
  expect(await Effect.runPromise(parseRecipeYaml({ source: "recipe.yml", content }))).toEqual({
    steps: [{ cmd: "first" }, { cmd: "second" }],
    meta: { cmd: "third" },
  });
});

test.each([
  ['value:  "bad\\q"', 1, 13],
  ['value:\n  -  "bad\\q"', 2, 10],
  ['value:\n  - item:  "bad\\q"', 2, 16],
  ['value: ["ok", ["bad\\q"]]', 1, 20],
] as const)("locates recipe scalar escapes in %s", async (content, line, column) => {
  const result = await Effect.runPromise(Effect.result(parseRecipeYaml({ source: "recipe.yml", content })));
  if (!Result.isFailure(result)) throw new Error("Expected invalid escape to fail");
  expect(result.failure).toMatchObject({
    line,
    column,
    message: expect.stringContaining("Invalid YAML escape"),
  });
});

test.each([
  ["key:value", 1, 5, "Add a space after ':' in a YAML mapping"],
  ["outer:\n  key:value", 2, 7, "Add a space after ':' in a YAML mapping"],
  ["steps:\n  - cmd: ok\n    key:value", 3, 9, "Add a space after ':' in a YAML mapping"],
  ["items:\n  - - x", 2, 5, "YAML reads this indicator as a sequence entry, not a plain scalar"],
] as const)("locates invalid recipe mapping or sequence in %s", async (content, line, column, message) => {
  const result = await Effect.runPromise(Effect.result(parseRecipeYaml({ source: "recipe.yml", content })));
  if (!Result.isFailure(result)) throw new Error("Expected invalid YAML to fail");
  expect(result.failure).toMatchObject({ line, column, message: expect.stringContaining(message) });
});
