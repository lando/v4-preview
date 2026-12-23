import { mapFailures } from "@lando/sdk/command-result";
import { ConfigTranslateError } from "@lando/sdk/errors";
import {
  isLandofileOverride,
  isPlainRecord,
  landofileLayerRank,
  mergeLandofiles,
  resolveLayerMergeRule,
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
  LandofileShape,
  formatValidationIssuePath,
} from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import type { UngatedReference } from "./conditional-settings.ts";
import type { MergedLegacyValue } from "./contract.ts";
import { dedupeDiagnostics, toolingOrderOverride } from "./diagnostics.ts";
import type { LegacyPrefixView } from "./effective-views.ts";
import { type ConvertedLayer, followEstablishedVariants } from "./established-variants.ts";
import { type DesiredPrefix, planLayerDeltas } from "./layer-delta.ts";
import { type PlannedLayer, replayDecodedDeltas } from "./layer-delta-replay.ts";
import { equal, record, sorted } from "./layer-delta-values.ts";
import { mergedToPlain, occurrencesAt } from "./legacy-merge.ts";
import {
  type HiddenVariantSetting,
  type LayerSettings,
  hiddenVariantSettings,
  planLiveRecipeLayers,
  ungatedSettings,
} from "./live-recipe-layers.ts";
import { type V4Wire, mapping } from "./lowering-contract.ts";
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

/** The closest setting the Lando 3 file wrote to this converted one. */
const closestOccurrence = (
  { layer, path }: Pick<HiddenVariantSetting, "layer" | "path">,
  folded: ReadonlyArray<LegacyPrefixView>,
) => {
  const view = folded.find(({ targetLayer }) => targetLayer === layer);
  const candidates = [...path.keys()]
    .map((index) => path.slice(0, path.length - index))
    .flatMap((candidate) => {
      const [section, name, ...setting] = candidate;
      return section === "services" && name !== undefined && setting.length > 0
        ? [[section, name, "overrides", ...setting], candidate]
        : [candidate];
    });
  return [...candidates, ["config"], ["recipe"]]
    .map((candidate) => occurrencesAt(view?.merged, candidate).at(-1))
    .find((found) => found !== undefined);
};

const hiddenVariantReview = (
  { layer, path, when }: HiddenVariantSetting,
  folded: ReadonlyArray<LegacyPrefixView>,
): ConfigTranslateDiagnostic[] => {
  const occurrence = closestOccurrence({ layer, path }, folded);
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

/** Settings of a file converted below every established file that one of those files replaces. */
const replacedSettings = (
  written: readonly { readonly layer: LandofileLayer; readonly fragment: V4Wire }[],
  established: ReadonlyArray<EstablishedLayer>,
  folded: ReadonlyArray<LegacyPrefixView>,
): ConfigTranslateDiagnostic[] => {
  const top = established.at(-1);
  const highest = folded.at(-1);
  if (
    top === undefined ||
    highest === undefined ||
    landofileLayerRank(highest.targetLayer) > landofileLayerRank(top.layer)
  )
    return [];
  const files = established.filter(
    ({ layer }) => landofileLayerRank(layer) > landofileLayerRank(highest.targetLayer),
  );
  const above = mergeLandofiles(files.map(({ fragment }) => fragment));
  const own = written.find(({ layer }) => layer === highest.targetLayer)?.fragment ?? {};
  const replaced = (
    value: unknown,
    over: unknown,
    path: readonly string[],
  ): readonly (readonly string[])[] => {
    if (value === undefined || over === undefined) return [];
    if (isPlainRecord(value) && isPlainRecord(over))
      return Object.entries(value).flatMap(([key, child]) => replaced(child, over[key], [...path, key]));
    const kind = resolveLayerMergeRule(LandofileShape, path).descriptor.kind;
    return kind === "keyed" || equal(value, over, path) ? [] : [path];
  };
  return ["services", "tooling", "events", "proxy"]
    .flatMap((section) => replaced(own[section], above[section], [section]))
    .flatMap((path) => {
      const occurrence = closestOccurrence({ layer: highest.targetLayer, path }, folded);
      if (occurrence === undefined) return [];
      const setting = formatValidationIssuePath(path);
      return [
        {
          kind: "needs-review" as const,
          sourceId: occurrence.sourceId,
          keyPath: occurrence.keyPath,
          ...spanOf(occurrence),
          message: `A file that loads after this one also sets ${setting}, so this value has no effect. Lando 3 applied it over the recipe.`,
          remediation: `To use it, set ${setting} in the later file instead.`,
        },
      ];
    });
};

const valueAtPath = (
  value: MergedLegacyValue | undefined,
  path: readonly string[],
): MergedLegacyValue | undefined =>
  path.reduce<MergedLegacyValue | undefined>(
    (current, key) => (current?.kind === "mapping" ? current.entries.get(key) : undefined),
    value,
  );

/** Point at the authored step or dependency that keeps needing a service an option can remove. */
const ungatedReview = (
  { layer, path, service, when }: UngatedReference & { readonly layer: LandofileLayer },
  folded: ReadonlyArray<LegacyPrefixView>,
): ConfigTranslateDiagnostic[] => {
  const merged = folded.find(({ targetLayer }) => targetLayer === layer)?.merged;
  const [section = "", name = "", ...rest] = path;
  const step = section === "events";
  const setting = step ? rest : rest.slice(1);
  const parents: readonly (readonly string[])[] = step
    ? [["events", String(name)]]
    : ["overrides", "services"].map((nested) => ["services", String(name), nested, "depends_on"]);
  // A lowered list can be shorter than the authored one, so accept only an entry that names the service.
  const isUse = (legacy: string) => legacy === service || /_nginx$/u.test(legacy);
  const occurrence = parents
    .flatMap((parent) => {
      const value = mergedToPlain(valueAtPath(merged, parent));
      const names: readonly (readonly [readonly (string | number)[], string])[] = Array.isArray(value)
        ? value.flatMap((entry: unknown, index) => {
            const legacy = typeof entry === "string" ? entry : Object.keys(mapping(entry))[0];
            return legacy === undefined
              ? []
              : [[typeof entry === "string" ? [index] : [index, legacy], legacy]];
          })
        : Object.keys(mapping(value)).map((legacy) => [[legacy], legacy] as const);
      const uses = names.filter(([, legacy]) => isUse(legacy));
      const exact = uses.find(([at]) => at[0] === setting[0]) ?? uses[0];
      return exact === undefined ? [parent] : [[...parent, ...exact[0]], parent];
    })
    .map((candidate) => occurrencesAt(merged, candidate).at(-1))
    .find((found) => found !== undefined);
  if (occurrence === undefined) return [];
  const condition = when.join(" or ");
  return [
    {
      kind: "needs-review",
      sourceId: occurrence.sourceId,
      keyPath: occurrence.keyPath,
      ...spanOf(occurrence),
      message: `This ${step ? "step" : "dependency"} needs ${service}, which exists only when ${condition}. It stays in every case, because moving it under that condition would change the list.`,
      remediation: `Before changing that option, remove ${service} from ${formatValidationIssuePath(path.slice(0, step ? 2 : 3))} in the converted file.`,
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
  const ungated = [
    ...ungatedSettings(settings),
    ...written.flatMap(
      ({ layer, ungated = [] }: { layer: LandofileLayer; ungated?: ConvertedLayer["ungated"] }) =>
        ungated.map((reference) => ({ ...reference, layer })),
    ),
  ].flatMap((reference) => ungatedReview(reference, folded));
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
    diagnostics: dedupeDiagnostics([
      ...lowered.diagnostics,
      ...orderOverrides,
      ...hidden,
      ...ungated,
      ...replacedSettings(written, established, folded),
    ]),
    required: [...new Set(outputs.map(({ targetLayer }) => targetLayer))],
  };
});
