import { expect, test } from "bun:test";
import { compileRecipeSource } from "@lando/sdk/recipes";
import type { RecipeSourceOption } from "@lando/sdk/schema";
import { Result } from "effect";
import { collectPrompts, createBufferedPromptIO } from "../../../src/recipes/prompts/index.ts";

const cases = [
  {
    option: { type: { kind: "string", minLength: 1, maxLength: 8, pattern: "^[a-z]+$" }, default: "base" },
    supplied: "chosen",
    expected: "chosen",
    invalid: "INVALID VALUE",
  },
  {
    option: { type: { kind: "boolean" }, default: true },
    supplied: "false",
    expected: false,
    invalid: "maybe",
  },
  {
    option: { type: { kind: "enum", values: [false, "false", "fast"] }, default: "false" },
    supplied: "fast",
    expected: "fast",
    invalid: "missing",
  },
] as const satisfies readonly {
  readonly option: RecipeSourceOption;
  readonly supplied: string;
  readonly expected: string | boolean;
  readonly invalid: string;
}[];

const promptsFor = (option: RecipeSourceOption) =>
  Result.getOrThrow(
    compileRecipeSource(
      {
        id: "ordinary-answers",
        title: "Ordinary answers",
        description: "Ordinary answer precedence",
        version: "1.0.0",
        config: {},
        options: { answer: { ...option, prompt: {} } },
      },
      { sourceKind: "local", packageName: "ordinary-answers", assets: [] },
    ),
  ).prompts ?? [];

test.each([...cases])(
  "explicit ordinary answers outrank defaults and interactive input %#",
  async (entry) => {
    for (const mode of [{}, { yes: true }, { nonInteractive: true }]) {
      const io = createBufferedPromptIO({ inputs: [] });
      expect(
        await collectPrompts({
          prompts: promptsFor(entry.option),
          answers: { answer: entry.supplied },
          io,
          ...mode,
        }),
      ).toEqual({ answer: entry.expected });
      expect(io.stderr()).toBe("");
    }
  },
);

test.each([...cases])("ordinary defaults preserve their types without reading input %#", async (entry) => {
  for (const mode of [{ yes: true }, { nonInteractive: true }]) {
    const io = createBufferedPromptIO({ inputs: [] });
    expect(await collectPrompts({ prompts: promptsFor(entry.option), io, ...mode })).toEqual({
      answer: entry.option.default,
    });
    expect(io.stderr()).toBe("");
  }
});

test.each([...cases])(
  "invalid explicit ordinary answers fail instead of using a default or input %#",
  async (entry) => {
    for (const mode of [{}, { yes: true }, { nonInteractive: true }]) {
      const io = createBufferedPromptIO({ inputs: [] });
      await expect(
        collectPrompts({
          prompts: promptsFor(entry.option),
          answers: { answer: entry.invalid },
          io,
          ...mode,
        }),
      ).rejects.toMatchObject({ _tag: "RecipePromptValidationError", promptName: "answer" });
      expect(io.stderr()).toBe("");
    }
  },
);

test("an explicit empty text answer outranks its nonempty default", async () => {
  expect(
    await collectPrompts({
      prompts: promptsFor({ type: { kind: "string" }, default: "base" }),
      answers: { answer: "" },
      yes: true,
      io: createBufferedPromptIO({ inputs: [] }),
    }),
  ).toEqual({ answer: "" });
});
