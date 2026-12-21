import { expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { RecipeMissingAnswerError } from "@lando/sdk/errors";
import type { RecipePrompt } from "@lando/sdk/schema";
import { collectPrompts, createStdioPromptIO } from "../../../src/recipes/prompts/index.ts";

const unanswered: readonly RecipePrompt[] = [
  { type: "select", name: "recipe", message: "Choose a recipe", choices: ["lamp", "lemp"] },
  { type: "text", name: "name", message: "App name" },
  {
    type: "multiselect",
    name: "addons",
    message: "Add-ons",
    choices: ["redis", "search"],
    validate: { min: 1 },
  },
  { type: "path", name: "webroot", message: "Web root" },
  { type: "secret", name: "token", message: "API token" },
  { type: "editor", name: "notes", message: "Notes" },
  { type: "number", name: "port", message: "Port", validate: { valueType: "number" } },
];

const endedIO = () => {
  const stdin = new PassThrough();
  stdin.end();
  const stdio = createStdioPromptIO({ stdin, stderr: new PassThrough() });
  let questions = 0;
  return {
    questions: () => questions,
    io: {
      ...stdio,
      write: (chunk: Parameters<typeof stdio.write>[0]) => {
        expect(++questions).toBe(1);
        return stdio.write(chunk);
      },
    },
  };
};

test.each(unanswered)(
  "collectPrompts fails once on EOF for $name",
  async (prompt) => {
    const { io, questions } = endedIO();

    const answers = collectPrompts({ prompts: [prompt], io });

    await expect(answers).rejects.toBeInstanceOf(RecipeMissingAnswerError);
    await expect(answers).rejects.toMatchObject({ promptName: prompt.name });
    expect(questions()).toBe(1);
  },
  1_000,
);

test.each([
  { prompt: { type: "confirm", name: "testing", message: "Enable testing?", default: true }, expected: true },
  { prompt: { type: "text", name: "host", message: "Host", default: "localhost" }, expected: "localhost" },
  { prompt: { type: "multiselect", name: "extras", message: "Extras", choices: ["redis"] }, expected: [] },
] satisfies ReadonlyArray<{ readonly prompt: RecipePrompt; readonly expected: unknown }>)(
  "collectPrompts takes what a blank line would at EOF for $prompt.name",
  async ({ prompt, expected }) => {
    const { io, questions } = endedIO();

    const answers = await collectPrompts({ prompts: [prompt], io });

    expect(answers[prompt.name]).toEqual(expected);
    expect(questions()).toBe(1);
  },
  1_000,
);

test("collectPrompts omits an optional prompt at EOF", async () => {
  const { io } = endedIO();

  const answers = await collectPrompts({
    prompts: [{ type: "text", name: "description", message: "Description", validate: { optional: true } }],
    io,
  });

  expect(Object.hasOwn(answers, "description")).toBe(false);
}, 1_000);
