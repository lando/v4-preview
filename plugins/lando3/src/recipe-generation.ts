import { mapFailures } from "@lando/sdk/command-result";
import { ConfigTranslateError, Lando3UnsupportedRecipeError } from "@lando/sdk/errors";
import { encodeLandofileSourceValue, isMergeDirective, isPlainRecord } from "@lando/sdk/landofile";
import { selectRecipeVariants } from "@lando/sdk/recipes";
import type { RecipeOptionValue } from "@lando/sdk/schema";
import { Effect } from "effect";
import type { Lando3TranslatorPorts } from "./contract.ts";
import type { LegacyPrefixView } from "./effective-views.ts";
import type { RecipeView } from "./established-recipe.ts";
import { equal } from "./layer-delta-values.ts";
import type { V4Wire } from "./lowering-contract.ts";

export const recipeFailure = (
  view: Pick<LegacyPrefixView, "layer">,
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

const sharesGeneratedLeaf = (generated: unknown, established: unknown): boolean => {
  if (isMergeDirective(established)) return equal(generated, encodeLandofileSourceValue(established));
  if (Array.isArray(generated))
    return (
      Array.isArray(established) &&
      generated.some((value: unknown, index) => sharesGeneratedLeaf(value, established[index]))
    );
  if (isPlainRecord(generated))
    return (
      isPlainRecord(established) &&
      Object.entries(generated).some(
        ([key, value]) => Object.hasOwn(established, key) && sharesGeneratedLeaf(value, established[key]),
      )
    );
  return generated !== undefined && Object.is(generated, established);
};

export const liveRecipeVariantMatcher = (
  fragments: readonly V4Wire[],
): ((entry: unknown) => boolean) | undefined => {
  const byCondition = new Map<string, V4Wire[]>();
  for (const { variants } of fragments) {
    if (!Array.isArray(variants)) continue;
    for (const entry of variants) {
      if (!isPlainRecord(entry) || typeof entry.when !== "string" || !isPlainRecord(entry.config)) continue;
      const existing = byCondition.get(entry.when);
      if (existing === undefined) byCondition.set(entry.when, [entry.config]);
      else existing.push(entry.config);
    }
  }
  if (byCondition.size === 0) return undefined;
  return (entry) =>
    isPlainRecord(entry) &&
    typeof entry.when === "string" &&
    isPlainRecord(entry.config) &&
    (byCondition.get(entry.when)?.some((config) => sharesGeneratedLeaf(entry.config, config)) ?? false);
};

export const recipeViewWithLiveVariants = (
  recipe: RecipeView,
  isLive: ((entry: unknown) => boolean) | undefined,
): Effect.Effect<RecipeView, ConfigTranslateError> => {
  const { variants } = recipe.fragment;
  const live: unknown[] = [];
  const selected: unknown[] = [];
  const partitioned = Array.isArray(variants) && isLive !== undefined;
  if (partitioned) {
    for (const entry of variants) {
      (isLive(entry) ? live : selected).push(entry);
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

/** A command that starts a new project, and fails or overwrites files in an app that already has one. */
const createsProject = (step: unknown): boolean =>
  /^lando-(?:create-project|(?:[a-z]+-)*scaffold)(?:\s|$)/.test(
    String(isPlainRecord(step) ? step.run : step),
  );

const withoutCreation = (build: V4Wire): V4Wire =>
  Object.fromEntries(
    Object.entries(build).flatMap(([phase, steps]) => {
      if (!Array.isArray(steps)) return [[phase, steps]];
      const kept = steps.filter((step) => !createsProject(step));
      return kept.length === 0 ? [] : [[phase, kept]];
    }),
  );

/** The recipe for an app that already exists: the same, without the build steps that create a project. */
export const forExistingApp = (fragment: V4Wire): V4Wire => ({
  ...fragment,
  ...(isPlainRecord(fragment.services)
    ? {
        services: Object.fromEntries(
          Object.entries(fragment.services).map(([name, service]) => {
            if (!isPlainRecord(service) || !isPlainRecord(service.build)) return [name, service];
            const { build, ...others } = service;
            const kept = withoutCreation(service.build);
            return [name, Object.keys(kept).length === 0 ? others : { ...others, build: kept }];
          }),
        ),
      }
    : {}),
  ...(Array.isArray(fragment.variants)
    ? {
        variants: fragment.variants.map((variant: unknown) =>
          isPlainRecord(variant) && isPlainRecord(variant.config)
            ? { ...variant, config: forExistingApp(variant.config) }
            : variant,
        ),
      }
    : {}),
});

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
    const generated = { provenance: decomposed.provenance, fragment: forExistingApp(decomposed.fragment) };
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
