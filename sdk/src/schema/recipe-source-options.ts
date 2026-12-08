import { optionValueMatchesDescriptor } from "../recipes/option-types.ts";
import type { PromptValidate } from "./prompt.ts";
import type { RecipePrompt } from "./recipe.ts";
import type { RecipeOptionValue } from "./recipe-identity.ts";
import type { RecipeOptionType } from "./recipe-snapshot.ts";
import type { RecipeSource, RecipeSourcePrompt } from "./recipe-source.ts";
import { type RecipeCompileIssue, recipeIssue } from "./recipe-source-error.ts";

const descriptorIssue = (type: RecipeOptionType): string | undefined => {
  switch (type.kind) {
    case "string": {
      if ((type.minLength ?? 0) < 0 || (type.maxLength ?? Number.POSITIVE_INFINITY) < (type.minLength ?? 0))
        return "String length bounds must be nonnegative and ordered.";
      if ([type.minLength, type.maxLength].some((bound) => bound !== undefined && !Number.isInteger(bound)))
        return "String length bounds must be integers.";
      if (type.pattern === undefined) return undefined;
      try {
        new RegExp(type.pattern);
        return undefined;
      } catch (error) {
        if (error instanceof SyntaxError) return "String pattern must be a valid regular expression.";
        throw error;
      }
    }
    case "number":
      return (type.max ?? Number.POSITIVE_INFINITY) >= (type.min ?? Number.NEGATIVE_INFINITY)
        ? undefined
        : "Number maximum must not be less than its minimum.";
    case "boolean":
      return undefined;
    case "enum":
      if (new Set(type.values).size !== type.values.length) return "Enum choices must be unique.";
      if (type.values.some((value) => typeof value === "number" && !Number.isFinite(value)))
        return "Enum numeric choices must be finite.";
      return undefined;
    case "array":
      if (!((type.minItems ?? 0) >= 0 && (type.maxItems ?? Number.POSITIVE_INFINITY) >= (type.minItems ?? 0)))
        return "Array item bounds must be nonnegative and ordered.";
      if ([type.minItems, type.maxItems].some((bound) => bound !== undefined && !Number.isInteger(bound)))
        return "Array item bounds must be integers.";
      return descriptorIssue(type.items);
    case "optional":
      return descriptorIssue(type.inner);
    default:
      return type satisfies never;
  }
};

const promptType = (descriptor: RecipeOptionType): RecipePrompt["type"] => {
  switch (descriptor.kind) {
    case "string":
      return "text";
    case "number":
      return "number";
    case "boolean":
      return "confirm";
    case "enum":
      return "select";
    case "array":
      return "multiselect";
    case "optional":
      return promptType(descriptor.inner);
    default:
      return descriptor satisfies never;
  }
};

const promptChoices = (descriptor: RecipeOptionType): RecipePrompt["choices"] => {
  switch (descriptor.kind) {
    case "enum":
      return descriptor.values;
    case "array":
      return promptChoices(descriptor.items);
    case "optional":
      return promptChoices(descriptor.inner);
    case "string":
    case "number":
    case "boolean":
      return undefined;
    default:
      return descriptor satisfies never;
  }
};

const promptValidation = (descriptor: RecipeOptionType): PromptValidate => {
  switch (descriptor.kind) {
    case "string":
    case "number": {
      const { kind, ...constraints } = descriptor;
      return { valueType: kind, ...constraints };
    }
    case "boolean":
      return { valueType: "boolean" };
    case "enum":
      return { valueType: "choice" };
    case "optional":
      return { ...promptValidation(descriptor.inner), optional: true };
    case "array": {
      const { kind, items, ...bounds } = descriptor;
      if (items.kind === "enum") return { valueType: kind, ...bounds };
      const { kind: valueType, ...constraints } = items;
      return { valueType: kind, ...bounds, items: { valueType, ...constraints } };
    }
    default:
      return descriptor satisfies never;
  }
};

const presentationMatches = (presentation: RecipeSourcePrompt, descriptor: RecipeOptionType): boolean => {
  const expected = promptType(descriptor);
  if (
    presentation.type !== undefined &&
    presentation.type !== expected &&
    !(expected === "text" && ["path", "editor"].includes(presentation.type))
  )
    return false;
  const choices = promptChoices(descriptor);
  return (
    presentation.choices === undefined ||
    (choices !== undefined &&
      presentation.choices.length === choices.length &&
      presentation.choices.every(
        (choice, index) => (typeof choice === "object" ? choice.value : choice) === choices[index],
      ))
  );
};

/** Compile each option independently; an invalid descriptor skips that option's default and prompt checks. */
export const compileSourceOptions = (
  source: RecipeSource,
): {
  readonly optionTypes: Record<string, RecipeOptionType>;
  readonly defaults: Record<string, RecipeOptionValue>;
  readonly prompts: RecipePrompt[];
  readonly issues: readonly RecipeCompileIssue[];
} => {
  const optionTypes: Record<string, RecipeOptionType> = {};
  const defaults: Record<string, RecipeOptionValue> = {};
  const prompts: RecipePrompt[] = [];
  const issues: RecipeCompileIssue[] = [];
  for (const [name, option] of Object.entries(source.options ?? {})) {
    if ("drop" in option) continue;
    if ("disposition" in option) {
      if (option.prompt?.type !== undefined && option.prompt.type !== "secret") {
        issues.push(
          recipeIssue(
            "secret-invalid",
            ["options", name, "prompt", "type"],
            "Secret options require a secret prompt.",
          ),
        );
        continue;
      }
      prompts.push({
        ...(option.prompt?.deprecated === undefined ? {} : { deprecated: option.prompt.deprecated }),
        name,
        message: option.prompt?.message ?? name,
        type: "secret",
        disposition: option.disposition,
      });
      continue;
    }
    const invalid = descriptorIssue(option.type);
    if (invalid !== undefined) {
      issues.push(recipeIssue("option-descriptor", ["options", name, "type"], invalid));
      continue;
    }
    const defaultMatches =
      option.default === undefined || optionValueMatchesDescriptor(option.type, option.default);
    if (!defaultMatches)
      issues.push(
        recipeIssue(
          "option-default",
          ["options", name, "default"],
          "Default does not match the option type and constraints.",
        ),
      );
    const presentationValid = option.prompt === undefined || presentationMatches(option.prompt, option.type);
    if (!presentationValid)
      issues.push(
        recipeIssue(
          "option-descriptor",
          ["options", name, "prompt"],
          "Prompt presentation does not match the option type or choices.",
        ),
      );
    if (!defaultMatches || !presentationValid) continue;
    Object.defineProperty(optionTypes, name, { value: option.type, enumerable: true });
    if (option.default !== undefined)
      Object.defineProperty(defaults, name, { value: option.default, enumerable: true });
    if (option.prompt === undefined) continue;
    const choices = option.prompt.choices ?? promptChoices(option.type);
    const { validationMessage, ...presentation } = option.prompt;
    prompts.push({
      ...presentation,
      name,
      message: option.prompt.message ?? name,
      type: option.prompt.type ?? promptType(option.type),
      ...(option.default === undefined ? {} : { default: option.default }),
      ...(choices === undefined ? {} : { choices }),
      validate: {
        ...promptValidation(option.type),
        ...(validationMessage === undefined ? {} : { message: validationMessage }),
      },
    });
  }
  return { optionTypes, defaults, prompts, issues };
};
