import { mapFailures } from "@lando/sdk/command-result";
import { ConfigTranslateError, Lando3UnsupportedRecipeError } from "@lando/sdk/errors";
import {
  isLandofileOverride,
  isPlainRecord,
  landofileLayerRank,
  mergeLandofiles,
} from "@lando/sdk/landofile";
import type {
  ConfigTranslateDiagnostic,
  ConfigTranslateOutput,
  ConfigTranslateSourceId,
  LandofileLayer,
  RecipeOptionValue,
} from "@lando/sdk/schema";
import { LandofileAuthoringFragment, LandofileAuthoringFragmentNative } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { reconcileRecipeComposerTooling, withRecipeServiceComposer } from "./composer-version.ts";
import type { Lando3TranslatorPorts } from "./contract.ts";
import {
  dedupeDiagnostics,
  droppedConfigKey,
  generatedRecipe,
  invalidOptionValue,
  toolingOrderOverride,
  unsupportedRecipe,
} from "./diagnostics.ts";
import { type LegacyPrefixView, requiredOptionViews } from "./effective-views.ts";
import { type DesiredPrefix, planLayerDeltas } from "./layer-delta.ts";
import { replayDecodedDeltas } from "./layer-delta-replay.ts";
import { equal, record, sorted } from "./layer-delta-values.ts";
import { occurrencesAt } from "./legacy-merge.ts";
import { classifyRecipe, mapConfigOptions } from "./recipe-options.ts";
import { spanOf } from "./service-diagnostics.ts";
import type { LoweredServicePrefix } from "./service-lowering.ts";

interface LoweredPrefix {
  readonly targetLayer: LandofileLayer;
  readonly sourceIds: ReadonlyArray<ConfigTranslateSourceId>;
  readonly fragment: Readonly<Record<string, unknown>>;
  readonly generated: boolean;
}
interface LoweredRecipes {
  readonly prefixes: ReadonlyArray<LoweredPrefix>;
  readonly diagnostics: ReadonlyArray<ConfigTranslateDiagnostic>;
  readonly decomposeCalls: number;
}
/** A layer core already validated as v4. Its fragment is the desired prefix, not a legacy source. */
export interface EstablishedLayer {
  readonly layer: LandofileLayer;
  readonly sourceIds: ReadonlyArray<ConfigTranslateSourceId>;
  readonly fragment: Readonly<Record<string, unknown>>;
}
/** Recipe identity recovered from an established layer's provenance. */
export interface EstablishedRecipe {
  readonly recipeId: string;
  readonly options: Readonly<Record<string, RecipeOptionValue>>;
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

const sortFragment = (fragment: object): Readonly<Record<string, unknown>> => record(sorted(fragment));

const optionMemoKey = (recipeId: string, options: Readonly<Record<string, RecipeOptionValue>>): string =>
  JSON.stringify({ recipeId, options: Object.fromEntries(Object.entries(options).sort()) });

export const lowerRecipeViews = Effect.fnUntraced(function* (
  ports: Lando3TranslatorPorts,
  folded: ReadonlyArray<LegacyPrefixView>,
  established?: EstablishedRecipe,
): Effect.fn.Return<LoweredRecipes, ConfigTranslateError, never> {
  const prefixes: LoweredPrefix[] = [];
  const diagnostics: ConfigTranslateDiagnostic[] = [];
  const memo = new Map<string, Pick<LoweredPrefix, "fragment" | "generated">>();
  let decomposeCalls = 0;
  if (established !== undefined)
    memo.set(optionMemoKey(established.recipeId, established.options), {
      fragment: established.fragment,
      generated: false,
    });
  const views =
    established === undefined
      ? requiredOptionViews(folded)
      : folded.filter((view) => view.recipe !== undefined || view.config !== undefined);
  for (const view of views) {
    let classification = classifyRecipe(view.recipe);
    if (classification === undefined && established !== undefined && view.config !== undefined) {
      classification = {
        _tag: "supported",
        recipeId: established.recipeId,
        pinned: {},
      };
    }
    if (classification === undefined) continue;
    const occurrence = occurrencesAt(view.recipe, []).at(-1) ?? occurrencesAt(view.config, []).at(-1);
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
    const factory = ports.decomposers.get(recipeId);
    const metadata = ports.recipeOptions.get(recipeId);
    if (factory === undefined || metadata === undefined)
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
      baseOptions: established?.recipeId === recipeId ? established.options : undefined,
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
    const key = optionMemoKey(recipeId, mapped.options);
    let recipe = memo.get(key);
    if (recipe === undefined) {
      const decomposer = factory({ redactor: ports.redactor });
      if (decomposer.producer.recipeId !== recipeId)
        return yield* Effect.fail(
          recipeFailure(view, {
            recipeId,
            reason: "unknown",
            keyPath: ["recipe"],
            message: `The bundled ${recipeId} decomposer has a mismatched producer.`,
            remediation: `Provide the bundled ${recipeId} decomposer with a matching producer recipeId.`,
          }),
        );
      decomposeCalls += 1;
      const decomposed = yield* decomposer
        .decompose({ producer: decomposer.producer, options: mapped.options, secrets: {} })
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
          new ConfigTranslateError({
            translator: "lando3",
            message: `The bundled ${recipeId} decomposer returned a non-mapping fragment.`,
            remediation: `Repair the bundled ${recipeId} decomposer to return an authoring mapping.`,
          }),
        );
      recipe = {
        fragment: sortFragment({ recipe: decomposed.provenance, ...decomposed.fragment }),
        generated: true,
      };
      memo.set(key, recipe);
    }
    const composer =
      mapped.composer === undefined
        ? undefined
        : withRecipeServiceComposer(recipe.fragment, mapped.composer, composerFacts);
    if (composer?.diagnostic !== undefined) diagnostics.push(composer.diagnostic);
    prefixes.push({
      targetLayer: view.targetLayer,
      sourceIds: view.sourceIds,
      fragment: composer?.fragment ?? recipe.fragment,
      generated: recipe.generated,
    });
    diagnostics.push(generatedRecipe({ recipeId, occurrence }));
  }
  return { prefixes, diagnostics, decomposeCalls };
});

interface RecipeLayerOutputPlan {
  readonly outputs: ReadonlyArray<ConfigTranslateOutput>;
  readonly diagnostics: ReadonlyArray<ConfigTranslateDiagnostic>;
  readonly required: ReadonlyArray<LandofileLayer>;
}

export const recipeLayerOutputs: (
  folded: ReadonlyArray<LegacyPrefixView>,
  lowered: LoweredRecipes,
  names: ReadonlyArray<ConfigTranslateOutput>,
  established?: ReadonlyArray<EstablishedLayer>,
  authored?: ReadonlyArray<LoweredServicePrefix>,
) => Effect.Effect<RecipeLayerOutputPlan, ConfigTranslateError> = Effect.fnUntraced(function* (
  folded: ReadonlyArray<LegacyPrefixView>,
  lowered: LoweredRecipes,
  names: ReadonlyArray<ConfigTranslateOutput>,
  established: ReadonlyArray<EstablishedLayer> = [],
  authored: ReadonlyArray<LoweredServicePrefix> = [],
): Effect.fn.Return<RecipeLayerOutputPlan, ConfigTranslateError> {
  let desired: LoweredPrefix["fragment"] = {};
  let generated = false;
  let establishedDesired: LoweredPrefix["fragment"] = {};
  let authoredDesired: LoweredPrefix["fragment"] = {};
  const diagnostics = [...lowered.diagnostics];
  const prefixes: DesiredPrefix[] = [];
  const layers = new Map([
    ...folded.map(({ targetLayer, sourceIds }) => [targetLayer, sourceIds] as const),
    ...established.map(({ layer, sourceIds }) => [layer, sourceIds] as const),
  ]);
  for (const { targetLayer, sourceIds } of authored) {
    layers.set(targetLayer, [...new Set([...(layers.get(targetLayer) ?? []), ...sourceIds])]);
  }
  for (const [layer, sourceIds] of [...layers].sort(
    ([a], [b]) => landofileLayerRank(a) - landofileLayerRank(b),
  )) {
    const known = established.find((item) => item.layer === layer);
    const recipe = lowered.prefixes.find(({ targetLayer }) => targetLayer === layer);
    if (known !== undefined) {
      establishedDesired = mergeLandofiles([establishedDesired, known.fragment]);
      desired = mergeLandofiles([desired, known.fragment]);
      generated = false;
    } else if (recipe !== undefined) {
      desired = recipe.fragment;
      generated = recipe.generated;
    }
    // A layer with no authored prefix keeps the previous authored services in force,
    // but an established overlay already merged into `desired` must stay on top.
    // A layer that does author services still overrides the recipe fragment.
    const authoredHere = authored.find((prefix) => prefix.targetLayer === layer);
    if (authoredHere !== undefined) authoredDesired = authoredHere.fragment;
    const effective = mergeLandofiles(
      authoredHere === undefined ? [authoredDesired, desired] : [desired, authoredDesired],
    );
    const tooling =
      known !== undefined
        ? undefined
        : reconcileRecipeComposerTooling(effective, {
            generated: generated ? desired : undefined,
            established: establishedDesired,
            authored: authoredDesired,
          });
    if (tooling !== undefined && tooling.retained.length > 0) {
      const legacy = folded.find(({ targetLayer }) => targetLayer === layer)?.merged;
      const occurrence =
        occurrencesAt(legacy, ["services", "appserver", "composer_version"]).at(-1) ??
        occurrencesAt(legacy, ["config", "composer_version"]).at(-1) ??
        occurrencesAt(legacy, ["config", "composer"]).at(-1);
      if (occurrence !== undefined)
        diagnostics.push({
          kind: "needs-review",
          sourceId: occurrence.sourceId,
          keyPath: occurrence.keyPath,
          ...spanOf(occurrence),
          message: `Composer is disabled, but conversion kept these tasks from an already converted layer: ${tooling.retained.join(", ")}.`,
          remediation: "Review those tasks before running them; remove any tasks that still need Composer.",
        });
    }
    prefixes.push({ layer, sourceIds, desired: tooling?.fragment ?? effective });
  }
  const plan = planLayerDeltas(prefixes);
  const replayed = yield* replayDecodedDeltas(prefixes, plan.emitted);
  const outputs: ConfigTranslateOutput[] = [];
  const orderOverrides: ConfigTranslateDiagnostic[] = [];
  for (const { layer, fragment } of replayed) {
    const known = established.find((item) => item.layer === layer);
    if (known !== undefined && equal(known.fragment, fragment)) continue;
    const name = names.find(({ targetLayer }) => targetLayer === layer);
    const combined = sortFragment({ ...fragment, ...(isPlainRecord(name?.fragment) ? name.fragment : {}) });
    if (Object.keys(combined).length === 0) continue;
    // A layer's sources are its whole prefix in layer order; the last one is the layer's own file.
    const sourceId = layers.get(layer)?.at(-1);
    const tooling = combined.tooling;
    if (sourceId !== undefined && isPlainRecord(tooling)) {
      for (const [task, entry] of Object.entries(tooling)) {
        if (!isPlainRecord(entry)) continue;
        for (const inputs of ["flags", "args"] as const) {
          if (isLandofileOverride(entry[inputs]))
            orderOverrides.push(toolingOrderOverride({ task, inputs, sourceId }));
        }
      }
    }
    const wire = yield* Schema.decodeUnknownEffect(LandofileAuthoringFragmentNative)(combined, {
      onExcessProperty: "error",
    }).pipe(
      Effect.flatMap((value) =>
        Schema.encodeEffect(LandofileAuthoringFragment)(value, { onExcessProperty: "error" }),
      ),
      mapFailures(
        (cause) =>
          new ConfigTranslateError({
            message: `Invalid directive fragment at ${layer}.`,
            cause,
            remediation: `Correct the recipe directive fragment for layer ${layer} so it validates as Landofile authoring.`,
          }),
      ),
    );
    outputs.push({
      targetLayer: layer,
      fragment: wire,
      sourceIds:
        Object.keys(fragment).length === 0
          ? (name?.sourceIds ?? [])
          : (folded.find(({ targetLayer }) => targetLayer === layer)?.sourceIds ?? known?.sourceIds ?? []),
    });
  }
  return {
    outputs,
    diagnostics: dedupeDiagnostics([...diagnostics, ...orderOverrides]),
    required: [...new Set(outputs.map(({ targetLayer }) => targetLayer))],
  };
});
