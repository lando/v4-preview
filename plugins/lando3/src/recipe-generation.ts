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

export const recipeVariantCondition = (entry: unknown): string | undefined =>
  isPlainRecord(entry) && typeof entry.when === "string" ? entry.when : undefined;

export const recipeViewWithLiveVariants = (
  recipe: RecipeView,
  liveConditions: ReadonlySet<string>,
): Effect.Effect<RecipeView, ConfigTranslateError> => {
  const { variants } = recipe.fragment;
  const live: unknown[] = [];
  const selected: unknown[] = [];
  const partitioned = Array.isArray(variants) && liveConditions.size > 0;
  if (partitioned) {
    for (const entry of variants) {
      const when = recipeVariantCondition(entry);
      (when !== undefined && liveConditions.has(when) ? live : selected).push(entry);
    }
  }
  const input = partitioned ? { ...recipe.fragment, variants: selected } : recipe.fragment;
  return Effect.fromResult(selectRecipeVariants(input, recipe.provenance.options)).pipe(
    Effect.map((fragment) => ({
      ...recipe,
      fragment: live.length === 0 ? fragment : { ...fragment, variants: live },
    })),
    mapFailures(
      (message) =>
        new ConfigTranslateError({
          translator: "lando3",
          message,
          remediation: `Correct the bundled ${recipe.provenance.id} recipe variant conditions.`,
        }),
    ),
  );
};

export const recipeGeneration = (ports: Lando3TranslatorPorts) => {
  const memo = new Map<string, RecipeView>();
  const generate = Effect.fnUntraced(function* (
    input: {
      readonly recipeId: string;
      readonly options: Readonly<Record<string, RecipeOptionValue>>;
    },
    view: LegacyPrefixView,
  ): Effect.fn.Return<RecipeView, ConfigTranslateError, never> {
    const { recipeId, options } = input;
    const key = JSON.stringify({
      recipeId,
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
    const generated = { provenance: decomposed.provenance, fragment: decomposed.fragment };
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
