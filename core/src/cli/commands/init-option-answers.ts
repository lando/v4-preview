import { RecipePromptValidationError } from "@lando/sdk/errors";
import { optionValueMatchesDescriptor } from "@lando/sdk/recipes";
import {
  ConfigTranslateSecretReference,
  PromptAnswer,
  type RecipeManifest,
  type RecipeOptionType,
  type RecipePrompt,
} from "@lando/sdk/schema";
import { Schema } from "effect";
import type { PromptAnswers } from "../../recipes/prompts/index";

export const validateInitSecretReferences = (
  prompts: readonly RecipePrompt[],
  answers: PromptAnswers,
): void => {
  for (const prompt of prompts) {
    if (prompt.type !== "secret" || !Object.hasOwn(answers, prompt.name)) continue;
    if (
      prompt.disposition?.kind === "secret-store" &&
      Schema.is(ConfigTranslateSecretReference)({
        disposition: "secret-store",
        reference: answers[prompt.name],
      })
    )
      continue;
    throw new RecipePromptValidationError({
      promptName: prompt.name,
      promptType: "secret",
      issue: "Expected one stored-secret reference.",
      message: `Invalid answer for secret recipe option ${prompt.name}.`,
      remediation: "Supply an existing ${secret:...} reference, not the secret value.",
    });
  }
};

const typedOption = (descriptor: RecipeOptionType, value: unknown): unknown => {
  if (optionValueMatchesDescriptor(descriptor, value)) return value;
  if (descriptor.kind === "optional") return typedOption(descriptor.inner, value);
  if (typeof value !== "string") return value;
  switch (descriptor.kind) {
    case "string":
      return value;
    case "enum":
      return descriptor.values.find((candidate) => String(candidate) === value) ?? value;
    case "boolean":
      return value === "true" ? true : value === "false" ? false : value;
    case "number":
      return value.trim() !== "" && Number.isFinite(Number(value)) ? Number(value) : value;
    case "array": {
      try {
        return JSON.parse(value);
      } catch (error) {
        if (error instanceof SyntaxError) return value;
        throw error;
      }
    }
    default:
      return descriptor satisfies never;
  }
};

export const checkedOption = (descriptor: RecipeOptionType, input: unknown, mode: "answer" | "authored") => {
  const value = mode === "answer" ? typedOption(descriptor, input) : input;
  return optionValueMatchesDescriptor(descriptor, value) && Schema.is(PromptAnswer)(value)
    ? value
    : undefined;
};

export const typedInitAnswers = (
  types: Readonly<Record<string, RecipeOptionType>>,
  values: PromptAnswers,
  prompts: readonly RecipePrompt[],
): PromptAnswers =>
  Object.fromEntries(
    Object.entries(values).map(([name, value]) => {
      const descriptor = types[name];
      if (name === "name" || descriptor === undefined) return [name, value];
      const typed = checkedOption(descriptor, value, "answer");
      if (typed === undefined)
        throw new RecipePromptValidationError({
          promptName: name,
          promptType: descriptor.kind,
          issue: "Option does not match its declared type.",
          message: `Invalid answer for recipe option ${name}.`,
          remediation:
            prompts.find((prompt) => prompt.name === name)?.validate?.message ??
            "Supply a value matching the recipe option descriptor.",
        });
      return [name, typed];
    }),
  );

const synthesizeOptionPrompt = (
  name: string,
  descriptor: RecipeOptionType,
  value: unknown,
): RecipePrompt | undefined => {
  let type: RecipePrompt["type"];
  switch (descriptor.kind) {
    case "boolean":
      type = "confirm";
      break;
    case "number":
      type = "number";
      break;
    case "enum":
      type = "select";
      break;
    case "array":
    case "string":
      type = "text";
      break;
    case "optional":
      return undefined;
    default:
      descriptor satisfies never;
      return undefined;
  }
  return {
    name,
    type,
    message: name,
    ...(value === undefined
      ? {}
      : { default: Array.isArray(value) ? JSON.stringify(value) : (value as string | number | boolean) }),
    ...(descriptor.kind === "enum" ? { choices: descriptor.values } : {}),
  };
};

export const initOptionPrompts = (manifest: RecipeManifest): readonly RecipePrompt[] => {
  const authored = manifest.prompts ?? [];
  const authoredByName = new Map(authored.map((prompt) => [prompt.name, prompt]));
  const optionEntries = Object.entries(manifest.snapshot?.optionTypes ?? {});
  const optionNames = new Set(optionEntries.map(([name]) => name));
  const emitted = new Set<string>();
  const prompts: RecipePrompt[] = [];
  let authoredCursor = 0;
  const flushLeadingNonOptionPrompts = (): void => {
    while (authoredCursor < authored.length) {
      const candidate = authored[authoredCursor];
      if (candidate === undefined || optionNames.has(candidate.name)) break;
      if (!emitted.has(candidate.name)) {
        prompts.push(candidate);
        emitted.add(candidate.name);
      }
      authoredCursor += 1;
    }
  };
  for (const [name, descriptor] of optionEntries) {
    flushLeadingNonOptionPrompts();
    const existing = authoredByName.get(name);
    if (existing !== undefined) {
      prompts.push(existing);
      emitted.add(name);
      if (authored[authoredCursor]?.name === name) authoredCursor += 1;
      continue;
    }
    const synthesized = synthesizeOptionPrompt(name, descriptor, manifest.snapshot?.defaults[name]);
    if (synthesized !== undefined) {
      prompts.push(synthesized);
      emitted.add(name);
    }
  }
  for (const prompt of authored) {
    if (!emitted.has(prompt.name)) {
      prompts.push(prompt);
      emitted.add(prompt.name);
    }
  }
  return prompts;
};
