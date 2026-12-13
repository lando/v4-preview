import { expect, test } from "bun:test";
import type { RecipePrompt } from "@lando/sdk/schema";
import { collectPrompts } from "../../../src/recipes/prompts/index.ts";

const mode: RecipePrompt = {
  name: "mode",
  type: "select",
  message: "Mode",
  choices: [{ label: "2", value: false }, 1, "fast"],
  validate: { valueType: "choice" },
};

const collect = (prompt: RecipePrompt, raw?: string) =>
  collectPrompts({
    prompts: [prompt],
    answers: raw === undefined ? {} : { [prompt.name]: raw },
    nonInteractive: true,
  });

test("raw false selects a boolean but a typed string default must match a string choice", async () => {
  expect(await collect(mode, "false")).toEqual({ mode: false });
  expect(await collect({ ...mode, default: false })).toEqual({ mode: false });
  await expect(collect({ ...mode, default: "false" })).rejects.toMatchObject({
    _tag: "RecipePromptValidationError",
    promptName: "mode",
  });
});

test("values and labels take precedence over one-based choice indices", async () => {
  expect(await collect(mode, "1")).toEqual({ mode: 1 });
  expect(await collect(mode, "2")).toEqual({ mode: false });
  expect(await collect(mode, "3")).toEqual({ mode: "fast" });
});

test("array answers preserve repeated choices while legacy multiselect deduplicates", async () => {
  const legacy: RecipePrompt = { name: "modes", type: "multiselect", message: "Modes", choices: ["a", "b"] };
  const array: RecipePrompt = { ...legacy, validate: { valueType: "array" } };
  expect(await collect(array, "b,b,a")).toEqual({ modes: ["b", "b", "a"] });
  expect(await collect(legacy, "b,b,a")).toEqual({ modes: ["b", "a"] });
});

test("invalid typed array defaults retain the recipe's validation message", async () => {
  const message = "Use at least two integers";
  const counts: RecipePrompt = {
    name: "counts",
    type: "multiselect",
    message: "Counts",
    validate: { valueType: "array", minItems: 2, items: { valueType: "number", integer: true }, message },
  };
  for (const value of [[2], [2, 1.5], [2, "2"]]) {
    await expect(collect({ ...counts, default: value })).rejects.toMatchObject({
      _tag: "RecipePromptValidationError",
      issue: message,
    });
  }
});
