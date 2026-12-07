import { NotImplementedError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { recipeInspectionFlags, recipeInspectionOptions } from "../../../commands/recipe-ts-authorization";
import {
  type RecipesDescribeResult,
  RecipesDescribeResultSchema,
  recipeRefFromInput,
  recipesDescribe,
  renderRecipesDescribeResult,
} from "../../../commands/recipes";
import type { LandoCommandSpec } from "../../../spec/command-base";
import { Args } from "../../../spec/metadata";

export const metaRecipesDescribeSpec: LandoCommandSpec<RecipesDescribeResult> = {
  resultSchema: RecipesDescribeResultSchema,
  id: "meta:recipes:describe",
  onlineAcquisition: true,
  mcpAllowed: true,
  summary: "Print a recipe's prompts and metadata.",
  namespace: "meta",
  topLevelAlias: "recipes:describe",
  aliases: ["recipes:describe"],
  bootstrap: "minimal",
  args: {
    ref: Args.string({ description: "Recipe ref: a bundled recipe id or a local path.", required: true }),
  },
  flags: recipeInspectionFlags(),
  run: (input) => {
    const ref = recipeRefFromInput(input);
    if (ref === "") {
      return Effect.fail(
        new NotImplementedError({
          message: "recipes:describe requires a recipe ref.",
          commandId: "meta:recipes:describe",
          remediation: "Example: lando recipes:describe lamp",
        }),
      );
    }
    return Effect.flatMap(recipeInspectionOptions(input), (options) => recipesDescribe(ref, options));
  },
  render: (result) => renderRecipesDescribeResult(result),
};
