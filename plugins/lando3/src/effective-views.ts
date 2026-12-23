import { landofileLayerRank } from "@lando/sdk/landofile";
import type { ConfigTranslateSourceId, LandofileLayer } from "@lando/sdk/schema";
import type { Lando3Source, Lando3SourceLayer, MergedLegacyValue } from "./contract.ts";
import { lando3SourceLayerOrder, lando3TargetLayer } from "./contract.ts";
import { mergeLegacySources, mergedToPlain } from "./legacy-merge.ts";

export interface LegacyPrefixView {
  /** Highest Lando 3 layer included in this prefix. */
  readonly layer: Lando3SourceLayer;
  /** Lando 4 destination for this view (`recipe` folds to `dist`). */
  readonly targetLayer: LandofileLayer;
  /** Every source folded into this prefix, in Lando 3 layer order. */
  readonly sourceIds: ReadonlyArray<ConfigTranslateSourceId>;
  /** Foreign-merged value through this layer, including every lower layer. */
  readonly merged: MergedLegacyValue | undefined;
  readonly recipe: MergedLegacyValue | undefined;
  readonly config: MergedLegacyValue | undefined;
}

const topLevel = (sources: ReadonlyArray<Lando3Source>, key: string): MergedLegacyValue | undefined => {
  const merged = mergeLegacySources(sources);
  return merged?.kind === "mapping" ? merged.entries.get(key) : undefined;
};
const rankOf = ({ layer }: Lando3Source): number => landofileLayerRank(lando3TargetLayer(layer));

/**
 * Files with no converted file between them, in the order the groups convert. A converted file loads over
 * everything below it, so each group is a conversion of its own on top of what the ones before it wrote.
 *
 * Lando 3 used one recipe for the whole app: the last one named, with the options every file gave it. So the
 * group naming it converts first and groups above it that set options next. The others then find the
 * recipe as they would in any converted file.
 */
export const conversionGroups = (
  sources: ReadonlyArray<Lando3Source>,
  converted: ReadonlyArray<{ readonly layer: LandofileLayer; readonly hasRecipe: boolean }>,
): ReadonlyArray<ReadonlyArray<Lando3Source>> => {
  const groups = new Map<number, Lando3Source[]>();
  for (const source of sources) {
    const below = converted.filter(({ layer }) => landofileLayerRank(layer) < rankOf(source)).length;
    groups.set(below, [...(groups.get(below) ?? []), source]);
  }
  const ordered = [...groups].sort(([left], [right]) => left - right).map(([, group]) => group);
  const recipes = ordered.map((group) => {
    const recipe = mergedToPlain(topLevel(group, "recipe"));
    return typeof recipe === "string" ? recipe : undefined;
  });
  const last = recipes.findLast((recipe) => recipe !== undefined);
  // A lower group naming the same recipe can hold it, unless one in between names another.
  const other = recipes.findLastIndex((recipe) => recipe !== undefined && recipe !== last);
  const naming = last === undefined ? undefined : ordered[recipes.indexOf(last, other + 1)];
  const known = converted.filter(({ hasRecipe }) => hasRecipe).map(({ layer }) => landofileLayerRank(layer));
  const recipeRank = Math.min(...known, ...(naming ?? []).map(rankOf));
  const setsOptions = (group: readonly Lando3Source[]) =>
    group !== naming &&
    group.every((source) => rankOf(source) > recipeRank) &&
    topLevel(group, "config") !== undefined;
  return [
    ...ordered.filter((group) => group === naming),
    ...ordered.filter(setsOptions),
    ...ordered.filter((group) => group !== naming && !setsOptions(group)),
  ];
};

/** One view per present Lando 3 layer, ascending. */
export const legacyPrefixViews = (sources: ReadonlyArray<Lando3Source>): ReadonlyArray<LegacyPrefixView> => {
  const sorted = [...sources].sort(
    (a, b) => lando3SourceLayerOrder(a.layer) - lando3SourceLayerOrder(b.layer),
  );
  return [...new Set(sorted.map(({ layer }) => layer))].map((layer) => {
    const prefix = sorted.filter(
      (source) => lando3SourceLayerOrder(source.layer) <= lando3SourceLayerOrder(layer),
    );
    const merged = mergeLegacySources(prefix);
    return {
      layer,
      targetLayer: lando3TargetLayer(layer),
      sourceIds: prefix.map(({ sourceId }) => sourceId),
      merged,
      recipe: merged?.kind === "mapping" ? merged.entries.get("recipe") : undefined,
      config: merged?.kind === "mapping" ? merged.entries.get("config") : undefined,
    };
  });
};

/** Keep the highest legacy prefix for each target, in Lando 4 layer order. */
export const foldToTargetLayers = (
  views: ReadonlyArray<LegacyPrefixView>,
): ReadonlyArray<LegacyPrefixView> => {
  const targets = new Map<LandofileLayer, LegacyPrefixView>();
  for (const view of views) {
    const previous = targets.get(view.targetLayer);
    if (
      previous === undefined ||
      lando3SourceLayerOrder(view.layer) > lando3SourceLayerOrder(previous.layer)
    ) {
      targets.set(view.targetLayer, view);
    }
  }
  return [...targets.values()].sort(
    (a, b) => lando3SourceLayerOrder(a.targetLayer) - lando3SourceLayerOrder(b.targetLayer),
  );
};

// Tagged plain projections contain authored spans, not option semantics. Drop all
// span properties recursively and sort keys so provenance/key order cannot add a view.
const stableKey = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map((child: unknown) => stableKey(child));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => key !== "span")
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, child]) => [key, stableKey(child)]),
    );
  }
  return value;
};

export const authoredAppserver = (view: LegacyPrefixView) => {
  const services = view.merged?.kind === "mapping" ? view.merged.entries.get("services") : undefined;
  const appserver = services?.kind === "mapping" ? services.entries.get("appserver") : undefined;
  return appserver?.kind === "mapping" ? appserver.entries : undefined;
};

/** Distinct effective options after the first prefix carrying a recipe. */
export const requiredOptionViews = (
  folded: ReadonlyArray<LegacyPrefixView>,
): ReadonlyArray<LegacyPrefixView> => {
  const required: LegacyPrefixView[] = [];
  let previousKey: string | undefined;
  for (const view of folded) {
    if (required.length === 0 && view.recipe === undefined) continue;
    const appserver = authoredAppserver(view);
    const key = JSON.stringify(
      stableKey([
        mergedToPlain(view.recipe),
        mergedToPlain(view.config),
        mergedToPlain(appserver?.get("composer_version")),
        mergedToPlain(appserver?.get("type")),
      ]),
    );
    if (key !== previousKey) {
      required.push(view);
      previousKey = key;
    }
  }
  return required;
};
