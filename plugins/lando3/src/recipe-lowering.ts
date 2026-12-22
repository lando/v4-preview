import { mapFailures } from "@lando/sdk/command-result";
import { ConfigTranslateError, Lando3UnsupportedRecipeError } from "@lando/sdk/errors";
import { isPlainRecord, landofileLayerRank, mergeLandofiles } from "@lando/sdk/landofile";
import { selectRecipeVariants } from "@lando/sdk/recipes";
import type {
  ConfigTranslateDiagnostic,
  ConfigTranslateSourceId,
  LandofileLayer,
  RecipeOptionValue,
} from "@lando/sdk/schema";
import { Effect } from "effect";
import { withRecipeServiceComposer, withoutComposerTooling } from "./composer-version.ts";
import type { Lando3TranslatorPorts } from "./contract.ts";
import { droppedConfigKey, generatedRecipe, invalidOptionValue, unsupportedRecipe } from "./diagnostics.ts";
import { type LegacyPrefixView, requiredOptionViews } from "./effective-views.ts";
import { type RecipeView, establishedRecipe, reconcileEstablishedRecipe } from "./established-recipe.ts";
import { record, sorted } from "./layer-delta-values.ts";
import { occurrencesAt } from "./legacy-merge.ts";
import { classifyRecipe, mapConfigOptions, replayableOptions } from "./recipe-options.ts";

interface LoweredPrefix {
  readonly targetLayer: LandofileLayer;
  readonly sourceIds: ReadonlyArray<ConfigTranslateSourceId>;
  readonly fragment: Readonly<Record<string, unknown>>;
}
export interface LoweredRecipes {
  readonly prefixes: ReadonlyArray<LoweredPrefix>;
  readonly diagnostics: ReadonlyArray<ConfigTranslateDiagnostic>;
  readonly decomposeCalls: number;
}
/** A layer already validated as v4, not a legacy source. */
export interface EstablishedLayer {
  readonly layer: LandofileLayer;
  readonly sourceIds: ReadonlyArray<ConfigTranslateSourceId>;
  readonly fragment: Readonly<Record<string, unknown>>;
}

const recipeFailure = (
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

export const lowerRecipeViews = Effect.fnUntraced(function* (
  ports: Lando3TranslatorPorts,
  folded: ReadonlyArray<LegacyPrefixView>,
  established: readonly EstablishedLayer[] = [],
): Effect.fn.Return<LoweredRecipes, ConfigTranslateError, never> {
  const prefixes: LoweredPrefix[] = [];
  const diagnostics: ConfigTranslateDiagnostic[] = [];
  const memo = new Map<string, RecipeView>();
  let decomposeCalls = 0;
  const generate = Effect.fnUntraced(function* (
    recipeId: string,
    options: Readonly<Record<string, RecipeOptionValue>>,
    view: LegacyPrefixView,
  ) {
    const key = JSON.stringify({ recipeId, options: Object.fromEntries(Object.entries(options).sort()) });
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    const decomposer = ports.decomposers.get(recipeId)?.({ redactor: ports.redactor });
    if (decomposer?.producer.recipeId !== recipeId)
      return yield* Effect.fail(
        recipeFailure(view, {
          recipeId,
          reason: "unknown",
          keyPath: ["recipe"],
          message: `The bundled ${recipeId} decomposer is unavailable or has a mismatched producer.`,
          remediation: `Provide the bundled ${recipeId} decomposer with a matching producer recipeId.`,
        }),
      );
    decomposeCalls += 1;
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
      return yield* Effect.fail(
        recipeFailure(view, {
          recipeId,
          reason: "unknown",
          keyPath: ["recipe"],
          message: `The bundled ${recipeId} decomposer returned a non-mapping fragment.`,
          remediation: `Repair the bundled ${recipeId} decomposer to return an authoring mapping.`,
        }),
      );
    const fragment = yield* Effect.fromResult(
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
  for (const view of established.length === 0 ? requiredOptionViews(folded) : folded) {
    const rank = landofileLayerRank(view.targetLayer);
    const current = establishedRecipe(
      mergeLandofiles(
        established.filter(({ layer }) => landofileLayerRank(layer) <= rank).map(({ fragment }) => fragment),
      ),
    );
    let classification = classifyRecipe(view.recipe);
    const serviceComposer = occurrencesAt(view.merged, ["services", "appserver", "composer_version"]).at(-1);
    if (
      classification === undefined &&
      current !== undefined &&
      (view.config !== undefined || serviceComposer !== undefined)
    ) {
      classification = {
        _tag: "supported",
        recipeId: current.provenance.id,
        pinned: {},
      };
    }
    if (classification === undefined) continue;
    const occurrence =
      occurrencesAt(view.recipe, []).at(-1) ?? occurrencesAt(view.config, []).at(-1) ?? serviceComposer;
    if (occurrence === undefined) continue;
    switch (classification._tag) {
      case "unsupported": {
        const diagnostic = unsupportedRecipe({ ...classification, occurrence });
        return yield* Effect.fail(
          recipeFailure(view, {
            recipeId: classification.legacyId,
            reason: classification.reason,
            keyPath: ["recipe"],
            message: diagnostic.message,
            remediation: diagnostic.remediation ?? "Use explicit v4 services.",
          }),
        );
      }
      case "supported":
        break;
      default:
        return classification satisfies never;
    }
    const { recipeId } = classification;
    const metadata = ports.recipeOptions.get(recipeId);
    if (metadata === undefined)
      return yield* Effect.fail(
        recipeFailure(view, {
          recipeId,
          reason: "unknown",
          keyPath: ["recipe"],
          message: `The bundled ${recipeId} decomposer is unavailable.`,
          remediation: `Provide the missing bundled ${recipeId} decomposer before converting.`,
        }),
      );
    const composerFacts = ports.serviceFacts.php?.composer;
    const oldMetadata = current === undefined ? undefined : ports.recipeOptions.get(current.provenance.id);
    const oldOptions =
      current === undefined || oldMetadata === undefined
        ? undefined
        : replayableOptions(current.provenance.options, oldMetadata.optionTypes);
    const mapped = mapConfigOptions(classification, view, {
      metadata,
      baseOptions: current?.provenance.id === recipeId ? oldOptions : undefined,
      established: current?.fragment,
      serviceFacts: ports.serviceFacts,
    });
    if (mapped.blocked)
      return yield* Effect.fail(
        new ConfigTranslateError({
          translator: "lando3",
          message: "config is a tagged file reference and was not read.",
          remediation:
            "Inline config as a mapping before converting, or run the app with Lando 3. File tags are not resolved during conversion.",
        }),
      );
    for (const invalid of mapped.invalid) {
      const diagnostic = invalidOptionValue({
        recipeId,
        legacyKey: invalid.legacyKey,
        option: invalid.option,
        occurrence: invalid.occurrences.at(-1) ?? occurrence,
        descriptor: invalid.spec,
      });
      return yield* Effect.fail(
        recipeFailure(view, {
          recipeId,
          reason: "invalid-option",
          keyPath: ["config", invalid.legacyKey],
          message: diagnostic.message,
          remediation: diagnostic.remediation ?? "Choose a supported option value.",
        }),
      );
    }
    for (const entry of mapped.dropped)
      for (const authored of entry.occurrences) {
        diagnostics.push(droppedConfigKey({ recipeId, legacyKey: entry.legacyKey, occurrence: authored }));
      }
    diagnostics.push(...mapped.diagnostics);
    const before =
      current === undefined
        ? undefined
        : oldOptions === undefined || !ports.decomposers.has(current.provenance.id)
          ? { provenance: current.provenance, fragment: {} }
          : yield* generate(current.provenance.id, oldOptions, view);
    const recipe = yield* generate(recipeId, mapped.options, view);
    const composer =
      mapped.composer === undefined
        ? undefined
        : withRecipeServiceComposer(
            { generated: recipe.fragment, current: current?.fragment },
            mapped.composer,
            composerFacts,
          );
    if (composer?.diagnostic !== undefined) diagnostics.push(composer.diagnostic);
    const withComposer = composer?.fragment ?? recipe.fragment;
    const after = {
      provenance: recipe.provenance,
      fragment: mapped.composerOff ? withoutComposerTooling(withComposer) : withComposer,
    };
    const rebased =
      current === undefined || before === undefined
        ? undefined
        : reconcileEstablishedRecipe({
            established: current,
            before,
            after,
            occurrence,
            optionOccurrences: mapped.optionOccurrences,
            explicitComposer: withComposer !== recipe.fragment,
            composerOff: mapped.composerOff,
            composerFacts,
          });
    if (rebased !== undefined) diagnostics.push(...rebased.diagnostics);
    prefixes.push({
      targetLayer: view.targetLayer,
      sourceIds: view.sourceIds,
      fragment: rebased?.fragment ?? record(sorted({ ...after.fragment, recipe: after.provenance })),
    });
    diagnostics.push(generatedRecipe({ recipeId, occurrence }));
  }
  return { prefixes, diagnostics, decomposeCalls };
});
