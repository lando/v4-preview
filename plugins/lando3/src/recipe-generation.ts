import { mapFailures } from "@lando/sdk/command-result";
import { ConfigTranslateError, Lando3UnsupportedRecipeError } from "@lando/sdk/errors";
import { isPlainRecord } from "@lando/sdk/landofile";
import { selectRecipeVariants } from "@lando/sdk/recipes";
import type { RecipeOptionValue } from "@lando/sdk/schema";
import { Effect } from "effect";
import type { Lando3TranslatorPorts } from "./contract.ts";
import type { LegacyPrefixView } from "./effective-views.ts";
import type { RecipeView } from "./established-recipe.ts";

export const recipeFailure = (
  view: LegacyPrefixView,
  details: {
    readonly recipeId: string;
    readonly reason: Lando3UnsupportedRecipeError["reason"];
    readonly message: string;
    readonly remediation: string;
    readonly keyPath: ReadonlyArray<string>;
  },
): ConfigTranslateError =>
  new ConfigTranslateError({
    message: details.message,
    remediation: details.remediation,
    translator: "lando3",
    cause: new Lando3UnsupportedRecipeError({ ...details, sourceLayer: view.layer }),
  });

export const recipeGeneration = (ports: Lando3TranslatorPorts) => {
  const memo = new Map<string, RecipeView>();
  const generate = Effect.fnUntraced(function* (
    input: {
      readonly recipeId: string;
      readonly options: Readonly<Record<string, RecipeOptionValue>>;
      readonly live: boolean;
    },
    view: LegacyPrefixView,
  ) {
    const { recipeId, options, live } = input;
    const key = JSON.stringify({
      recipeId,
      live,
      options: Object.fromEntries(Object.entries(options).sort()),
    });
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    const decomposer = ports.decomposers.get(recipeId)?.({ redactor: ports.redactor });
    if (decomposer?.producer.recipeId !== recipeId)
      return yield* recipeFailure(view, {
        recipeId,
        reason: "unknown",
        keyPath: ["recipe"],
        message: `The bundled ${recipeId} decomposer is unavailable or has a mismatched producer.`,
        remediation: `Provide the bundled ${recipeId} decomposer with a matching producer recipeId.`,
      });
    const decomposed = yield* decomposer
      .decompose({ producer: decomposer.producer, options, secrets: {} })
      .pipe(
        mapFailures(
          (cause) =>
            new ConfigTranslateError({
              translator: "lando3",
              cause,
              message: ports.redactor.redactString(cause.message),
              remediation: ports.redactor.redactString(cause.remediation),
            }),
        ),
      );
    if (!isPlainRecord(decomposed.fragment))
      return yield* recipeFailure(view, {
        recipeId,
        reason: "unknown",
        keyPath: ["recipe"],
        message: `The bundled ${recipeId} decomposer returned a non-mapping fragment.`,
        remediation: `Repair the bundled ${recipeId} decomposer to return an authoring mapping.`,
      });
    const fragment = live
      ? decomposed.fragment
      : yield* Effect.fromResult(
          selectRecipeVariants(decomposed.fragment, decomposed.provenance.options),
        ).pipe(
          mapFailures(
            (message) =>
              new ConfigTranslateError({
                translator: "lando3",
                message,
                remediation: `Correct the bundled ${recipeId} recipe variant conditions.`,
              }),
          ),
        );
    const generated = { provenance: decomposed.provenance, fragment };
    memo.set(key, generated);
    return generated;
  });
  return {
    generate,
    get decomposeCalls() {
      return memo.size;
    },
  };
};
