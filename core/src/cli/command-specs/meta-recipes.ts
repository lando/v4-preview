import { NotImplementedError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { builtInMeta } from "../built-in-command-meta";
import { recipeInspectionOptions } from "../commands/recipe-ts-authorization";
import {
  type RecipesDescribeResult,
  RecipesDescribeResultSchema,
  type RecipesListResult,
  RecipesListResultSchema,
  type RecipesValidateResult,
  RecipesValidateResultSchema,
  recipePathFromInput,
  recipeRefFromInput,
  recipesDescribe,
  recipesList,
  recipesValidate,
  renderRecipesDescribeResult,
  renderRecipesListResult,
  renderRecipesValidateResult,
} from "../commands/recipes";
import type { LandoCommandSpec } from "../spec/command-spec";

export const metaRecipesListSpec: LandoCommandSpec<RecipesListResult> = {
  ...builtInMeta("meta:recipes:list"),
  resultSchema: RecipesListResultSchema,
  run: () => recipesList,
  render: (result, _input, ctx) => renderRecipesListResult(result, ctx),
};

export const metaRecipesDescribeSpec: LandoCommandSpec<RecipesDescribeResult> = {
  ...builtInMeta("meta:recipes:describe"),
  resultSchema: RecipesDescribeResultSchema,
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
  render: (result, _input, ctx) => renderRecipesDescribeResult(result, ctx),
};

export const metaRecipesValidateSpec: LandoCommandSpec<RecipesValidateResult> = {
  ...builtInMeta("meta:recipes:validate"),
  resultSchema: RecipesValidateResultSchema,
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
  completion: (result) => ({ ok: true, exitCode: result.valid ? 0 : 1 }),
  render: (result, _input, ctx) => renderRecipesValidateResult(result, ctx),
};
