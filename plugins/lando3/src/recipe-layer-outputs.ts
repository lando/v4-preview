import { mapFailures } from "@lando/sdk/command-result";
import { ConfigTranslateError } from "@lando/sdk/errors";
import {
  isLandofileOverride,
  isPlainRecord,
  landofileLayerRank,
  mergeLandofiles,
} from "@lando/sdk/landofile";
import type { ConfigTranslateDiagnostic, ConfigTranslateOutput, LandofileLayer } from "@lando/sdk/schema";
import { LandofileAuthoringFragment, LandofileAuthoringFragmentNative } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { dedupeDiagnostics, toolingOrderOverride } from "./diagnostics.ts";
import type { LegacyPrefixView } from "./effective-views.ts";
import { type DesiredPrefix, planLayerDeltas } from "./layer-delta.ts";
import { replayDecodedDeltas } from "./layer-delta-replay.ts";
import { equal, record, sorted } from "./layer-delta-values.ts";
import type { V4Wire } from "./lowering-contract.ts";
import type { EstablishedLayer, LoweredRecipes } from "./recipe-lowering.ts";
import type { LoweredServicePrefix } from "./service-lowering.ts";

interface RecipeLayerOutputPlan {
  readonly outputs: ReadonlyArray<ConfigTranslateOutput>;
  readonly diagnostics: ReadonlyArray<ConfigTranslateDiagnostic>;
  readonly required: ReadonlyArray<LandofileLayer>;
  readonly layers: readonly V4Wire[];
}

type RecipeLayers = Pick<LoweredRecipes, "prefixes" | "diagnostics">;

export const recipeLayerOutputs: (
  folded: ReadonlyArray<LegacyPrefixView>,
  lowered: RecipeLayers,
  names: ReadonlyArray<ConfigTranslateOutput>,
  established?: ReadonlyArray<EstablishedLayer>,
  authored?: ReadonlyArray<LoweredServicePrefix>,
) => Effect.Effect<RecipeLayerOutputPlan, ConfigTranslateError> = Effect.fnUntraced(function* (
  folded: ReadonlyArray<LegacyPrefixView>,
  lowered: RecipeLayers,
  names: ReadonlyArray<ConfigTranslateOutput>,
  established: ReadonlyArray<EstablishedLayer> = [],
  authored: ReadonlyArray<LoweredServicePrefix> = [],
): Effect.fn.Return<RecipeLayerOutputPlan, ConfigTranslateError> {
  let desired: V4Wire = {};
  let authoredDesired: V4Wire = {};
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
  const plan = planLayerDeltas(prefixes);
  const replayed = yield* replayDecodedDeltas(prefixes, plan.emitted);
  const outputs: ConfigTranslateOutput[] = [];
  const orderOverrides: ConfigTranslateDiagnostic[] = [];
  for (const { layer, fragment } of replayed) {
    const known = established.find((item) => item.layer === layer);
    if (known !== undefined && equal(known.fragment, fragment)) continue;
    const name = names.find(({ targetLayer }) => targetLayer === layer);
    const combined = record(sorted({ ...fragment, ...(isPlainRecord(name?.fragment) ? name.fragment : {}) }));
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
    diagnostics: dedupeDiagnostics([...lowered.diagnostics, ...orderOverrides]),
    required: [...new Set(outputs.map(({ targetLayer }) => targetLayer))],
    layers: replayed.map(({ fragment }) => fragment),
  };
});
