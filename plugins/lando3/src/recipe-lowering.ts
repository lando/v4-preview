import { ConfigTranslateError } from "@lando/sdk/errors";
import { decodeLandofileSourceValue, isPlainRecord, mergeLandofiles } from "@lando/sdk/landofile";
import type { ConfigTranslateDiagnostic, ConfigTranslateSourceId, LandofileLayer } from "@lando/sdk/schema";
import { Effect } from "effect";
import { withRecipeServiceComposer, withoutComposerTooling } from "./composer-version.ts";
import type { Lando3TranslatorPorts } from "./contract.ts";
import { generatedRecipe, invalidOptionValue, unsupportedRecipe } from "./diagnostics.ts";
import { type LegacyPrefixView, requiredOptionViews } from "./effective-views.ts";
import { establishedRecipe, reconcileEstablishedRecipe } from "./established-recipe.ts";
import {
  UNKNOWN_LAMP,
  establishedAppRecipe,
  withEstablishedTasks,
  withRecipeTasks,
} from "./lando3-defaults.ts";
import { record, sorted } from "./layer-delta-values.ts";
import { occurrencesAt } from "./legacy-merge.ts";
import type { V4Wire } from "./lowering-contract.ts";
import {
  liveRecipeVariantMatcher,
  recipeFailure,
  recipeGeneration,
  recipeViewWithLiveVariants,
} from "./recipe-generation.ts";
import { mapping } from "./recipe-layer-choices.ts";
import { classifyRecipe, mapConfigOptions, namedRecipe, replayableOptions } from "./recipe-options.ts";
import { type RecipePhpCandidates, recipePhpCandidates } from "./recipe-php-candidates.ts";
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
  /**
   * Whether these files name the recipe, so they hold it with its variants. Over a converted file that names
   * it they hold only what changes, and each fragment includes the converted files below it.
   */
  readonly live: boolean;
  /** What the established recipe defines at its options, once a file above it sets recipe config. */
  readonly established: V4Wire | undefined;
  readonly phpCandidates: RecipePhpCandidates;
}
/** A layer already validated as v4, not a legacy source. */
export interface EstablishedLayer {
  readonly layer: LandofileLayer;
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

export const lowerRecipeViews = Effect.fnUntraced(function* (
  ports: Lando3TranslatorPorts,
  folded: ReadonlyArray<LegacyPrefixView>,
  established: readonly EstablishedLayer[] = [],
): Effect.fn.Return<LoweredRecipes, ConfigTranslateError, never> {
  const prefixes: LoweredPrefix[] = [];
  const diagnostics: ConfigTranslateDiagnostic[] = [];
  const generation = recipeGeneration(ports);
  let establishedDefaults: V4Wire | undefined;
  let phpCandidateSource: Parameters<typeof recipePhpCandidates>[0] | undefined;
  const layers = established.map(({ fragment }) => fragment);
  const below = mergeLandofiles(layers);
  const current = establishedRecipe(below);
  const recipeBelow = establishedAppRecipe(below, namedRecipe(folded));
  const live = current === undefined && folded.some(({ recipe }) => recipe !== undefined);
  for (const view of live ? requiredOptionViews(folded) : folded) {
    let classification = classifyRecipe(view.recipe);
    const serviceComposer = occurrencesAt(view.merged, ["services", "appserver", "composer_version"]).at(-1);
    if (
      classification === undefined &&
      recipeBelow !== undefined &&
      (view.config !== undefined || serviceComposer !== undefined)
    ) {
      classification = {
        _tag: "supported",
        ...recipeBelow,
        pinned: {},
      };
    }
    const occurrence =
      occurrencesAt(view.recipe, []).at(-1) ?? occurrencesAt(view.config, []).at(-1) ?? serviceComposer;
    if (occurrence === undefined) continue;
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
    if (classification === undefined) continue;
    const { recipeId, lando3Id } = classification;
    const oldMetadata = current === undefined ? undefined : ports.recipeOptions.get(current.provenance.id);
    const oldOptions =
      current === undefined || oldMetadata === undefined
        ? undefined
        : replayableOptions(current.provenance.options, oldMetadata.optionTypes);
    const oldInput =
      current === undefined || oldOptions === undefined || !ports.decomposers.has(current.provenance.id)
        ? undefined
        : { recipeId: current.provenance.id, options: oldOptions };
    const isLive = liveRecipeVariantMatcher(layers);
    const switching = recipeBelow !== undefined && recipeId !== recipeBelow.recipeId;
    const switchVariants =
      switching && oldInput !== undefined && isLive !== undefined
        ? (yield* generation.generate(oldInput, view)).fragment.variants
        : undefined;
    if (switching && isLive !== undefined && Array.isArray(switchVariants) && switchVariants.some(isLive)) {
      const span = spanOf(occurrence);
      const location = `${occurrence.sourceId}${span.span === undefined ? "" : `:${span.span.start.line}`}`;
      const from = recipeBelow.lando3Id === UNKNOWN_LAMP ? recipeBelow.recipeId : recipeBelow.lando3Id;
      const message = `${location}: This file can't switch the app from the ${from} recipe to ${lando3Id}.`;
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
    const invalid = mapped.invalid[0];
    if (invalid !== undefined) {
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
      fragment: withRecipeTasks(
        mapped.composerOff ? withoutComposerTooling(withComposer) : withComposer,
        lando3Id,
        below,
      ),
    };
    const rebased =
      current === undefined || before === undefined
        ? undefined
        : reconcileEstablishedRecipe({
            established: current,
            establishedVariants: layers.map(({ variants }) => variants),
            before: {
              ...before,
              fragment:
                current.provenance.id === "lamp"
                  ? withEstablishedTasks(before.fragment, current.fragment)
                  : before.fragment,
            },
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
    const selected = {
      ...record(sorted({ ...after.fragment, recipe: after.provenance })),
      ...(variants === undefined
        ? {}
        : { variants: stripVariants ? variants.map(withoutVariantComposer) : variants }),
    };
    if (ports.serviceFacts.php?.phpExtensions !== undefined)
      phpCandidateSource = {
        finalLegacy: folded.at(-1)?.merged,
        generated,
        selected: { ...after, fragment: selected },
        established: current,
        establishedLayers: layers,
        optionOccurrences: mapped.optionOccurrences,
      };
    prefixes.push({
      targetLayer: view.targetLayer,
      sourceIds: view.sourceIds,
      fragment: rebased?.fragment ?? selected,
    });
    diagnostics.push(generatedRecipe({ recipeId, occurrence }));
  }
  return {
    prefixes,
    diagnostics,
    decomposeCalls: generation.decomposeCalls,
    live,
    established: establishedDefaults,
    phpCandidates: phpCandidateSource === undefined ? new Map() : recipePhpCandidates(phpCandidateSource),
  };
});
