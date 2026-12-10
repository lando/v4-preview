import { NotImplementedError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { recipeInspectionFlags, recipeInspectionOptions } from "../../../commands/recipe-ts-authorization";
import {
  type RecipesValidateResult,
  RecipesValidateResultSchema,
  recipePathFromInput,
  recipesValidate,
  renderRecipesValidateResult,
} from "../../../commands/recipes";
import type { LandoCommandSpec } from "../../../spec/command-base";
import { Args } from "../../../spec/metadata";

export const metaRecipesValidateSpec: LandoCommandSpec<RecipesValidateResult> = {
  resultSchema: RecipesValidateResultSchema,
  id: "meta:recipes:validate",
  onlineAcquisition: true,
  mcpAllowed: true,
  summary: "Validate a recipe against the published schema.",
  namespace: "meta",
  topLevelAlias: "recipes:validate",
  aliases: ["recipes:validate"],
  bootstrap: "minimal",
  args: {
    path: Args.string({
      description: "Path to a recipe source or directory.",
      required: true,
    }),
  },
  flags: recipeInspectionFlags(),
  run: (input) => {
    const path = recipePathFromInput(input);
    if (path === "") {
      return Effect.fail(
        new NotImplementedError({
          message: "recipes:validate requires a recipe path.",
          commandId: "meta:recipes:validate",
          remediation: "Example: lando recipes:validate ./",
        }),
      );
    }
    return Effect.flatMap(recipeInspectionOptions(input), (options) => recipesValidate(path, options));
  },
  render: (result) => renderRecipesValidateResult(result),
};
