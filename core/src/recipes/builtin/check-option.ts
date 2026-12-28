import type { RecipeOptionCheck } from "@lando/engine/services/recipe-option-check";
import { sameRecipeFamily } from "@lando/sdk/recipes";
import { suggestionForUnknownKey } from "@lando/sdk/schema";
import { Effect } from "effect";
import { checkedOption } from "../../cli/commands/init-option-answers.ts";
import { finiteValues } from "../variant-answers.ts";
import { lookupRecipeSnapshot } from "./snapshots.ts";

export const checkOption: RecipeOptionCheck["Service"]["check"] = (producer, name, input, mode, options) => {
  const redactValue = options?.redactValue === true;
  const snapshot = lookupRecipeSnapshot(producer.recipeId);
  if (!snapshot || !sameRecipeFamily(producer, snapshot.identity)) return Effect.succeed(undefined);
  const descriptor = Object.hasOwn(snapshot.optionTypes, name) ? snapshot.optionTypes[name] : undefined;
  if (!descriptor) {
    const names = Object.keys(snapshot.optionTypes);
    const typo = suggestionForUnknownKey(name, names);
    const expected = `Choose an option: ${names.join(", ")}.`;
    return Effect.succeed({
      accepted: false,
      message: `The bundled ${producer.recipeId} recipe does not declare recipe.options.${name}.`,
      suggestion: typo ? `${typo} ${expected}` : expected,
    });
  }
  const value = checkedOption(descriptor, input, mode);
  if (value !== undefined) return Effect.succeed({ accepted: true, value });
  const choices = finiteValues(descriptor);
  const typo =
    typeof input === "string" && choices
      ? suggestionForUnknownKey(
          input,
          choices.filter(
            (choice): choice is string =>
              typeof choice === "string" && Math.abs(choice.length - input.length) <= 2,
          ),
        )
      : undefined;
  const type = descriptor.kind === "optional" ? descriptor.inner : descriptor;
  const expected = choices
    ? `Choose one of: ${choices.map((choice) => JSON.stringify(choice)).join(", ")}.`
    : type.kind === "string" && type.pattern
      ? `Enter text matching ${type.pattern}.`
      : `Enter a valid ${type.kind} value.`;
  const option = `recipe.options.${name}`;
  if (
    typeof input === "number" &&
    (type.kind === "string" ||
      (type.kind === "enum" && type.values.some((value) => typeof value === "string")))
  ) {
    const text = String(input);
    return Effect.succeed({
      accepted: false,
      message: redactValue
        ? `Lando read a number for ${option}, but this option takes text.`
        : `Lando read the number ${input} for ${option}, but this option takes text.`,
      suggestion:
        redactValue || checkedOption(descriptor, text, "authored") === undefined
          ? `Put the value in quotes. ${expected}`
          : `Put the value in quotes: ${name}: "${text}"`,
    });
  }
  if (type.kind === "boolean" && (input === "true" || input === "false"))
    return Effect.succeed({
      accepted: false,
      message: `Lando read text for ${option}, but this option takes a boolean.`,
      suggestion: redactValue
        ? `${expected} Remove the quotes.`
        : `${expected} Remove the quotes: ${name}: ${input}`,
    });
  return Effect.succeed({
    accepted: false,
    message: `The bundled ${producer.recipeId} recipe does not accept this value for recipe.options.${name}.`,
    suggestion: typo ? `${typo} ${expected}` : expected,
  });
};
