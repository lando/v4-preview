import { expect, test } from "bun:test";
import { compileRecipeSource } from "@lando/sdk/recipes";
import { RecipeSource } from "@lando/sdk/schema";
import { Result, Schema } from "effect";

const base = { id: "example", title: "Example", description: "Example", version: "1.0.0", config: {} };
const context = { sourceKind: "local", packageName: "example", assets: [] } as const;

test.each([
  { postInit: [{ type: "message", text: "done" }] },
  { postInit: [{ type: "command", cmd: "app:start" }] },
  { runs: ["app:start"] },
  { fetchAllowlist: ["https://example.invalid/**"] },
  {
    options: {
      choice: {
        type: { kind: "string" },
        prompt: {
          message: "Choose",
          choicesFrom: { command: "app:info", parse: "lines" },
        },
      },
    },
  },
])("rejects retired author fields instead of stripping them: %j", (retired) => {
  const result = Schema.decodeUnknownResult(RecipeSource)(
    { ...base, ...retired },
    { onExcessProperty: "error" },
  );
  expect(Result.isFailure(result)).toBe(true);
  expect(Result.isFailure(compileRecipeSource({ ...base, ...retired }, context))).toBe(true);
});

test("compiles ordered messages with options-only conditions", () => {
  const source = {
    ...base,
    options: { enabled: { type: { kind: "boolean" }, default: true } },
    messages: [{ text: "first" }, { text: "second", when: "options.enabled" }],
  };
  const compiled = Result.getOrThrow(compileRecipeSource(source, context));
  expect(compiled.messages).toEqual(source.messages);
  expect(
    Result.isFailure(
      compileRecipeSource({ ...source, messages: [{ text: "bad", when: "env.HOME" }] }, context),
    ),
  ).toBe(true);
});
