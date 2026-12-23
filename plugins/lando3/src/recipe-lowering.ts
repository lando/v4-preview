import { ConfigTranslateError } from "@lando/sdk/errors";
import {
  decodeLandofileSourceValue,
  isPlainRecord,
  landofileLayerRank,
  mergeLandofiles,
} from "@lando/sdk/landofile";
import type { ConfigTranslateDiagnostic, ConfigTranslateSourceId, LandofileLayer } from "@lando/sdk/schema";
import { Effect } from "effect";
import { withRecipeServiceComposer, withoutComposerTooling } from "./composer-version.ts";
import type { Lando3TranslatorPorts, LegacyOccurrence } from "./contract.ts";
import { generatedRecipe, invalidOptionValue, recipeSetting, unsupportedRecipe } from "./diagnostics.ts";
import { type LegacyPrefixView, requiredOptionViews } from "./effective-views.ts";
import { establishedRecipe, reconcileEstablishedRecipe } from "./established-recipe.ts";
import { record, sorted } from "./layer-delta-values.ts";
import { occurrencesAt } from "./legacy-merge.ts";
import { type V4Wire, mapping } from "./lowering-contract.ts";
import {
  liveRecipeVariantMatcher,
  recipeFailure,
  recipeGeneration,
  recipeViewWithLiveVariants,
} from "./recipe-generation.ts";
import { classifyRecipe, mapConfigOptions, replayableOptions } from "./recipe-options.ts";
import { spanOf } from "./service-diagnostics.ts";

interface LoweredPrefix {
  readonly targetLayer: LandofileLayer;
  readonly sourceIds: ReadonlyArray<ConfigTranslateSourceId>;
  readonly fragment: Readonly<Record<string, unknown>>;
}
export interface LoweredRecipes {
  readonly prefixes: ReadonlyArray<LoweredPrefix>;
  readonly diagnostics: ReadonlyArray<ConfigTranslateDiagnostic>;
  readonly decomposeCalls: number;
  /** Layers that load before the established file naming the recipe, so they can't set its options. */
  readonly covered: ReadonlySet<LandofileLayer>;
  /**
   * Whether these files name the recipe, so they hold it with its variants. Over a converted file that names
   * it they hold only what changes, and each fragment includes the converted files below it.
   */
  readonly live: boolean;
  /** What the established recipe defines at its options, once a file above it sets recipe config. */
  readonly established: V4Wire | undefined;
}
/** A layer already validated as v4, not a legacy source. */
export interface EstablishedLayer {
  readonly layer: LandofileLayer;
  readonly sourceIds: ReadonlyArray<ConfigTranslateSourceId>;
  readonly fragment: Readonly<Record<string, unknown>>;
}

/** The recipe as `lando init` writes it: its base settings beside its variants, directives intact. */
const liveRecipe = (
  generated: V4Wire,
): { readonly fragment: V4Wire; readonly variants?: readonly V4Wire[] } => {
  const { variants, ...fragment } = mapping(decodeLandofileSourceValue(generated));
  return { fragment, ...(Array.isArray(variants) ? { variants: variants.filter(isPlainRecord) } : {}) };
};

const withoutVariantComposer = (entry: V4Wire): V4Wire =>
  isPlainRecord(entry.config) && isPlainRecord(entry.config.tooling)
    ? { ...entry, config: withoutComposerTooling(entry.config) }
    : entry;

/** The options a file's `config` maps to, or the reason it can't convert. */
const validOptions = (
  mapped: ReturnType<typeof mapConfigOptions>,
  {
    view,
    recipeId,
    occurrence,
  }: {
    readonly view: LegacyPrefixView;
    readonly recipeId: string;
    readonly occurrence: LegacyOccurrence;
  },
): Effect.Effect<ReturnType<typeof mapConfigOptions>, ConfigTranslateError> => {
  if (mapped.blocked)
    return Effect.fail(
      new ConfigTranslateError({
        translator: "lando3",
        message: "config is a tagged file reference and was not read.",
        remediation:
          "Inline config as a mapping before converting, or run the app with Lando 3. File tags are not resolved during conversion.",
      }),
    );
  const invalid = mapped.invalid[0];
  if (invalid === undefined) return Effect.succeed(mapped);
  const diagnostic = invalidOptionValue({
    recipeId,
    legacyKey: invalid.legacyKey,
    option: invalid.option,
    occurrence: invalid.occurrences.at(-1) ?? occurrence,
    descriptor: invalid.spec,
  });
  return Effect.fail(
    recipeFailure(view, {
      recipeId,
      reason: "invalid-option",
      keyPath: ["config", invalid.legacyKey],
      message: diagnostic.message,
      remediation: diagnostic.remediation ?? "Choose a supported option value.",
    }),
  );
};

/** A recipe this file names that Lando 3 ignored too, since the file that names the last one wins. */
const ignoredRecipe = (
  classification: Extract<ReturnType<typeof classifyRecipe>, { _tag: "supported" }>,
  { provenance }: NonNullable<ReturnType<typeof establishedRecipe>>,
  occurrence: LegacyOccurrence,
): readonly ConfigTranslateDiagnostic[] =>
  classification.recipeId === provenance.id &&
  Object.entries(classification.pinned).every(([option, value]) => provenance.options[option] === value)
    ? []
    : [
        recipeSetting({
          kind: "dropped",
          occurrence,
          message: `A file that loads after this one names the ${provenance.id} recipe, so Lando 3 ignored this one too.`,
          remediation: "Nothing is lost. To change the recipe, change the file that names it.",
        }),
      ];

/** Options this file changed in Lando 3, which the established file above it now holds. */
const uncarriedOptions = Effect.fnUntraced(function* (
  ports: Lando3TranslatorPorts,
  view: LegacyPrefixView,
  { provenance, fragment }: NonNullable<ReturnType<typeof establishedRecipe>>,
  occurrence: LegacyOccurrence,
): Effect.fn.Return<readonly ConfigTranslateDiagnostic[], ConfigTranslateError> {
  const metadata = ports.recipeOptions.get(provenance.id);
  if (metadata === undefined) return [];
  const mapped = yield* validOptions(
    mapConfigOptions({ _tag: "supported", recipeId: provenance.id, pinned: {} }, view, {
      metadata,
      baseOptions: replayableOptions(provenance.options, metadata.optionTypes),
      established: fragment,
      serviceFacts: ports.serviceFacts,
    }),
    { view, recipeId: provenance.id, occurrence },
  );
  return [
    // Nothing moves out of this file, so a note that a value moved does not apply.
    ...mapped.diagnostics.filter(({ kind }) => kind !== "rewritten"),
    ...[...mapped.optionOccurrences].flatMap(([option, changed]) =>
      mapped.options[option] === provenance.options[option]
        ? []
        : [
            recipeSetting({
              kind: "dropped",
              occurrence: changed,
              message: `The file that names the ${provenance.id} recipe sets ${option} to ${provenance.options[option]} and loads after this one, so this value would have no effect.`,
              remediation: `To use it, set recipe.options.${option} to ${mapped.options[option]} in the file that names the recipe.`,
            }),
          ],
    ),
  ];
});

export const lowerRecipeViews = Effect.fnUntraced(function* (
  ports: Lando3TranslatorPorts,
  folded: ReadonlyArray<LegacyPrefixView>,
  established: readonly EstablishedLayer[] = [],
): Effect.fn.Return<LoweredRecipes, ConfigTranslateError, never> {
  const prefixes: LoweredPrefix[] = [];
  const diagnostics: ConfigTranslateDiagnostic[] = [];
  const covered = new Set<LandofileLayer>();
  const generation = recipeGeneration(ports);
  let establishedDefaults: V4Wire | undefined;
  // Files below the one that names the recipe can't set its options.
  const covering = establishedRecipe(mergeLandofiles(established.map(({ fragment }) => fragment)));
  const live = covering === undefined && folded.some(({ recipe }) => recipe !== undefined);
  for (const view of live ? requiredOptionViews(folded) : folded) {
    const rank = landofileLayerRank(view.targetLayer);
    const layers = established.filter(({ layer }) => landofileLayerRank(layer) <= rank);
    const establishedPrefix = mergeLandofiles(layers.map(({ fragment }) => fragment));
    const current = establishedRecipe(establishedPrefix);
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
    const occurrence =
      occurrencesAt(view.recipe, []).at(-1) ?? occurrencesAt(view.config, []).at(-1) ?? serviceComposer;
    if (occurrence === undefined) continue;
    const isCovered = covering !== undefined && current === undefined;
    if (isCovered) covered.add(view.targetLayer);
    switch (classification?._tag) {
      case undefined:
        break;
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
    if (isCovered) {
      const named = occurrencesAt(view.recipe, []).at(-1);
      if (classification !== undefined && named !== undefined)
        diagnostics.push(...ignoredRecipe(classification, covering, named));
      diagnostics.push(...(yield* uncarriedOptions(ports, view, covering, occurrence)));
      continue;
    }
    if (classification === undefined) continue;
    const { recipeId } = classification;
    const oldMetadata = current === undefined ? undefined : ports.recipeOptions.get(current.provenance.id);
    const oldOptions =
      current === undefined || oldMetadata === undefined
        ? undefined
        : replayableOptions(current.provenance.options, oldMetadata.optionTypes);
    const oldInput =
      current === undefined || oldOptions === undefined || !ports.decomposers.has(current.provenance.id)
        ? undefined
        : { recipeId: current.provenance.id, options: oldOptions };
    const isLive = liveRecipeVariantMatcher(layers.map(({ fragment }) => fragment));
    const switching = current !== undefined && recipeId !== current.provenance.id;
    const switchVariants =
      switching && oldInput !== undefined && isLive !== undefined
        ? (yield* generation.generate(oldInput, view)).fragment.variants
        : undefined;
    if (switching && isLive !== undefined && Array.isArray(switchVariants) && switchVariants.some(isLive)) {
      const span = spanOf(occurrence);
      const location = `${occurrence.sourceId}${span.span === undefined ? "" : `:${span.span.start.line}`}`;
      const message = `${location}: This file can't switch the app from the ${current.provenance.id} recipe to ${recipeId}.`;
      const remediation = `Remove the recipe line from this file, or create a new app with lando init --recipe ${recipeId}.`;
      return yield* new ConfigTranslateError({
        translator: "lando3",
        message,
        remediation,
        diagnostics: [
          {
            kind: "unsupported",
            sourceId: occurrence.sourceId,
            keyPath: occurrence.keyPath,
            ...span,
            message,
            remediation,
          },
        ],
      });
    }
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
    const mapped = yield* validOptions(
      mapConfigOptions(classification, view, {
        metadata,
        baseOptions: current?.provenance.id === recipeId ? oldOptions : undefined,
        established: current?.fragment,
        serviceFacts: ports.serviceFacts,
      }),
      { view, recipeId, occurrence },
    );
    diagnostics.push(...mapped.diagnostics);
    const priorGenerated = oldInput === undefined ? undefined : yield* generation.generate(oldInput, view);
    if (priorGenerated !== undefined)
      establishedDefaults = (yield* recipeViewWithLiveVariants(priorGenerated, undefined)).fragment;
    const before =
      current === undefined
        ? undefined
        : priorGenerated === undefined
          ? { provenance: current.provenance, fragment: {} }
          : yield* recipeViewWithLiveVariants(priorGenerated, isLive);
    const generated = yield* generation.generate({ recipeId, options: mapped.options }, view);
    // The files that name the recipe keep its variants live. A layer converted over a file that already
    // holds the recipe is a delta against its variants, so the rest of its recipe is selected first.
    const { variants, fragment: recipeBase } = live
      ? liveRecipe(generated.fragment)
      : {
          variants: undefined,
          fragment: (yield* recipeViewWithLiveVariants(
            generated,
            current?.provenance.id === recipeId ? isLive : undefined,
          )).fragment,
        };
    const composer =
      mapped.composer === undefined
        ? undefined
        : withRecipeServiceComposer(
            { generated: recipeBase, current: current?.fragment },
            mapped.composer,
            composerFacts,
          );
    if (composer?.diagnostic !== undefined) diagnostics.push(composer.diagnostic);
    const withComposer = composer?.fragment ?? recipeBase;
    const after = {
      provenance: generated.provenance,
      fragment: mapped.composerOff ? withoutComposerTooling(withComposer) : withComposer,
    };
    const rebased =
      current === undefined || before === undefined
        ? undefined
        : reconcileEstablishedRecipe({
            established: current,
            establishedVariants: layers.map(({ fragment }) => fragment.variants),
            before,
            after,
            occurrence,
            optionOccurrences: mapped.optionOccurrences,
            explicitComposer: withComposer !== recipeBase,
            composerOff: mapped.composerOff,
            composerFacts,
          });
    if (rebased !== undefined) diagnostics.push(...rebased.diagnostics);
    // A recipe with its own "off" value keeps the tasks behind that option.
    const stripVariants = mapped.composerOff && mapped.options.composer !== false;
    const newRecipe = { ...after.fragment, recipe: after.provenance };
    prefixes.push({
      targetLayer: view.targetLayer,
      sourceIds: view.sourceIds,
      fragment: rebased?.fragment ?? {
        ...record(sorted(newRecipe)),
        ...(variants === undefined
          ? {}
          : { variants: stripVariants ? variants.map(withoutVariantComposer) : variants }),
      },
    });
    diagnostics.push(generatedRecipe({ recipeId, occurrence }));
  }
  return {
    prefixes,
    diagnostics,
    decomposeCalls: generation.decomposeCalls,
    covered,
    live,
    established: establishedDefaults,
  };
});
