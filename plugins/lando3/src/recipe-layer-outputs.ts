import { mapFailures } from "@lando/sdk/command-result";
import { ConfigTranslateError } from "@lando/sdk/errors";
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
} from "@lando/sdk/schema";
import {
  LandofileAuthoringFragment,
  LandofileAuthoringFragmentNative,
  formatValidationIssuePath,
} from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { dedupeDiagnostics, toolingOrderOverride } from "./diagnostics.ts";
import type { LegacyPrefixView } from "./effective-views.ts";
import { followEstablishedVariants } from "./established-variants.ts";
import { type DesiredPrefix, planLayerDeltas } from "./layer-delta.ts";
import { type PlannedLayer, replayDecodedDeltas } from "./layer-delta-replay.ts";
import { equal, record, sorted } from "./layer-delta-values.ts";
import { occurrencesAt } from "./legacy-merge.ts";
import {
  type HiddenVariantSetting,
  type LayerSettings,
  hiddenVariantSettings,
  planLiveRecipeLayers,
} from "./live-recipe-layers.ts";
import type { V4Wire } from "./lowering-contract.ts";
import type { EstablishedLayer, LoweredRecipes } from "./recipe-lowering.ts";
import { spanOf } from "./service-diagnostics.ts";
import type { LoweredServicePrefix } from "./service-lowering.ts";

interface RecipeLayerOutputPlan {
  readonly outputs: ReadonlyArray<ConfigTranslateOutput>;
  readonly diagnostics: ReadonlyArray<ConfigTranslateDiagnostic>;
  readonly required: ReadonlyArray<LandofileLayer>;
}

/** Files above established layers are deltas against the documents those layers already resolve to. */
const planEstablishedLayers = (
  layers: readonly (readonly [LandofileLayer, readonly ConfigTranslateSourceId[]])[],
  input: {
    readonly folded: ReadonlyArray<LegacyPrefixView>;
    readonly lowered: LoweredRecipes;
    readonly established: ReadonlyArray<EstablishedLayer>;
    readonly authored: ReadonlyArray<LoweredServicePrefix>;
  },
): readonly PlannedLayer[] => {
  const { folded, lowered, established, authored } = input;
  let desired: V4Wire = {};
  let authoredDesired: V4Wire = {};
  const prefixes: DesiredPrefix[] = [];
  for (const [layer, sourceIds] of layers) {
    const known = established.find((item) => item.layer === layer);
    desired = known
      ? mergeLandofiles([desired, known.fragment])
      : (lowered.prefixes.find(({ targetLayer }) => targetLayer === layer)?.fragment ?? desired);
    // A layer with no authored prefix keeps the previous authored services in force,
    // but an established overlay already merged into `desired` must stay on top.
    // A layer that does author services still overrides the recipe fragment.
    const authoredHere = authored.find((prefix) => prefix.targetLayer === layer);
    if (authoredHere !== undefined) authoredDesired = authoredHere.fragment;
    prefixes.push({
      layer,
      sourceIds,
      ...(known !== undefined &&
      folded.every(({ targetLayer }) => landofileLayerRank(layer) < landofileLayerRank(targetLayer))
        ? { existing: known.fragment }
        : {}),
      desired: mergeLandofiles(
        authoredHere === undefined ? [authoredDesired, desired] : [desired, authoredDesired],
      ),
    });
  }
  const { emitted } = planLayerDeltas(prefixes);
  return prefixes.map(({ layer, desired }, index) => ({
    layer,
    desired,
    fragment: emitted[index]?.fragment ?? {},
  }));
};

const layerSettings = (
  layers: readonly (readonly [LandofileLayer, unknown])[],
  lowered: LoweredRecipes,
  authored: ReadonlyArray<LoweredServicePrefix>,
): readonly LayerSettings[] => {
  let recipe: V4Wire | undefined;
  let user: V4Wire = {};
  return layers.map(([layer]) => {
    recipe = lowered.prefixes.find(({ targetLayer }) => targetLayer === layer)?.fragment ?? recipe;
    user = authored.find(({ targetLayer }) => targetLayer === layer)?.fragment ?? user;
    return { layer, recipe, authored: user };
  });
};

/** Point at the closest setting the file wrote to the one that disappeared. */
const hiddenVariantReview = (
  { layer, path, when }: HiddenVariantSetting,
  folded: ReadonlyArray<LegacyPrefixView>,
): ConfigTranslateDiagnostic[] => {
  const view = folded.find(({ targetLayer }) => targetLayer === layer);
  const candidates = [...path.keys()]
    .map((index) => path.slice(0, path.length - index))
    .flatMap((candidate) => {
      const [section, name, ...setting] = candidate;
      return section === "services" && name !== undefined && setting.length > 0
        ? [[section, name, "overrides", ...setting], candidate]
        : [candidate];
    });
  const occurrence = [...candidates, ["config"], ["recipe"]]
    .map((candidate) => occurrencesAt(view?.merged, candidate).at(-1))
    .find((found) => found !== undefined);
  if (occurrence === undefined) return [];
  return [
    {
      kind: "needs-review",
      sourceId: occurrence.sourceId,
      keyPath: occurrence.keyPath,
      ...spanOf(occurrence),
      message: `This file removes ${formatValidationIssuePath(path)}. The recipe also sets it when ${when}, and the removal stays in force then too.`,
      remediation: `Before turning that option on, remove ${formatValidationIssuePath(path)} from the converted file.`,
    },
  ];
};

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
  const layers = new Map([
    ...folded.map(({ targetLayer, sourceIds }) => [targetLayer, sourceIds] as const),
    ...established.map(({ layer, sourceIds }) => [layer, sourceIds] as const),
  ]);
  for (const { targetLayer, sourceIds } of authored) {
    layers.set(targetLayer, [...new Set([...(layers.get(targetLayer) ?? []), ...sourceIds])]);
  }
  const ordered = [...layers].sort(([a], [b]) => landofileLayerRank(a) - landofileLayerRank(b));
  const settings = established.length === 0 ? layerSettings(ordered, lowered, authored) : [];
  const replayed =
    established.length === 0
      ? yield* replayDecodedDeltas(planLiveRecipeLayers(settings), "select-variants")
      : yield* replayDecodedDeltas(
          planEstablishedLayers(ordered, { folded, lowered, established, authored }),
          "fold",
        );
  const hidden = hiddenVariantSettings(settings, replayed).flatMap((setting) =>
    hiddenVariantReview(setting, folded),
  );
  const written =
    established.length === 0
      ? replayed
      : followEstablishedVariants(
          replayed.map(({ layer, fragment }) => ({
            layer,
            fragment,
            authored: established.some((item) => item.layer === layer)
              ? undefined
              : (authored.findLast(
                  ({ targetLayer }) => landofileLayerRank(targetLayer) <= landofileLayerRank(layer),
                )?.fragment ?? {}),
          })),
        );
  const outputs: ConfigTranslateOutput[] = [];
  const orderOverrides: ConfigTranslateDiagnostic[] = [];
  for (const [index, { layer, fragment }] of written.entries()) {
    const known = established.find((item) => item.layer === layer);
    if (known !== undefined && equal(known.fragment, fragment)) continue;
    const name = names.find(({ targetLayer }) => targetLayer === layer);
    // The recipe's own variants are written as the recipe spells them.
    const { variants, ...settled } = fragment;
    const combined = {
      ...record(sorted({ ...settled, ...(isPlainRecord(name?.fragment) ? name.fragment : {}) })),
      ...(variants === undefined ? {} : { variants }),
    };
    if (Object.keys(combined).length === 0) continue;
    // A layer's sources are its whole prefix in layer order; the last one is the layer's own file.
    const sourceId = layers.get(layer)?.at(-1);
    const tooling = replayed[index]?.fragment.tooling;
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
    diagnostics: dedupeDiagnostics([...lowered.diagnostics, ...orderOverrides, ...hidden]),
    required: [...new Set(outputs.map(({ targetLayer }) => targetLayer))],
  };
});
