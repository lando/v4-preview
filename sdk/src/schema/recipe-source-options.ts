import type { PromptChoiceConstraint, PromptValidate } from "./prompt.ts";
import type { RecipePrompt } from "./recipe.ts";
import type { RecipeOptionValue } from "./recipe-identity.ts";
import {
  type RecipeOptionType,
  inspectRecipeOptionType,
  optionValueMatchesDescriptor,
} from "./recipe-option.ts";
import type { RecipeSource, RecipeSourcePrompt } from "./recipe-source.ts";
import { type RecipeCompileIssue, recipeIssue } from "./recipe-source-error.ts";
import { conditionIssue, constraintMessageIssue } from "./recipe-source-layers.ts";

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

const constraintIssues = (
  source: RecipeSource,
  name: string,
  descriptor: RecipeOptionType,
  hasPrompt: boolean,
  constraints: readonly PromptChoiceConstraint[],
  priorOptions: ReadonlySet<string>,
): readonly RecipeCompileIssue[] => {
  const issues: RecipeCompileIssue[] = [];
  if (!hasPrompt) {
    issues.push(
      recipeIssue(
        "option-descriptor",
        ["options", name, "constraints"],
        "Option constraints require a prompt declaration.",
      ),
    );
  }
  const choices = promptChoices(descriptor);
  if (choices === undefined) {
    issues.push(
      recipeIssue(
        "option-descriptor",
        ["options", name, "constraints"],
        "Option constraints require an enumerated option.",
      ),
    );
    return issues;
  }
  const allowedValues = new Set(
    choices.map((choice) => (typeof choice === "object" ? choice.value : choice)),
  );
  for (const [index, rule] of constraints.entries()) {
    const whenIssue = conditionIssue(
      source,
      rule.when,
      ["options", name, "constraints", index, "when"],
      "options",
      priorOptions,
    );
    if (whenIssue !== undefined) issues.push(whenIssue);
    const seen = new Set<string | number | boolean>();
    let validExcluded = 0;
    for (const [valueIndex, excluded] of rule.exclude.entries()) {
      if (!allowedValues.has(excluded)) {
        issues.push(
          recipeIssue(
            "option-descriptor",
            ["options", name, "constraints", index, "exclude", valueIndex],
            "Excluded choice is not declared by the option.",
          ),
        );
      } else if (seen.has(excluded)) {
        issues.push(
          recipeIssue(
            "option-descriptor",
            ["options", name, "constraints", index, "exclude", valueIndex],
            "Excluded choice is duplicated.",
          ),
        );
      } else {
        seen.add(excluded);
        validExcluded += 1;
      }
    }
    if (validExcluded >= allowedValues.size) {
      issues.push(
        recipeIssue(
          "option-descriptor",
          ["options", name, "constraints", index, "exclude"],
          "Constraint cannot exclude every choice declared by the option.",
        ),
      );
    }
    if (rule.message !== undefined) {
      const msgIssue = constraintMessageIssue(
        source,
        rule.message,
        ["options", name, "constraints", index, "message"],
        priorOptions,
      );
      if (msgIssue !== undefined) issues.push(msgIssue);
    }
  }
  return issues;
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
  const priorOptions = new Set<string>();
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
    const invalid = inspectRecipeOptionType(option.type);
    if (invalid !== undefined) {
      priorOptions.add(name);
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
    const optionConstraintIssues =
      option.constraints !== undefined && option.constraints.length > 0
        ? constraintIssues(
            source,
            name,
            option.type,
            option.prompt !== undefined,
            option.constraints,
            priorOptions,
          )
        : [];
    issues.push(...optionConstraintIssues);
    priorOptions.add(name);
    if (!defaultMatches || !presentationValid || optionConstraintIssues.length > 0) continue;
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
      ...(option.constraints !== undefined && option.constraints.length > 0
        ? { constraints: option.constraints }
        : {}),
      validate: {
        ...promptValidation(option.type),
        ...(validationMessage === undefined ? {} : { message: validationMessage }),
      },
    });
  }
  return { optionTypes, defaults, prompts, issues };
};
