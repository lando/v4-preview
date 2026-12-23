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
  /** Foreign-merged value of this layer and the ones below it, back to the closest converted file. */
  readonly merged: MergedLegacyValue | undefined;
  readonly recipe: MergedLegacyValue | undefined;
  readonly config: MergedLegacyValue | undefined;
}

/**
 * One view per present Lando 3 layer, ascending. A prefix starts over above a file already converted: that
 * file loads over everything below it, so a view above it must not repeat what lies under it.
 */
export const legacyPrefixViews = (
  sources: ReadonlyArray<Lando3Source>,
  converted: readonly LandofileLayer[] = [],
): ReadonlyArray<LegacyPrefixView> => {
  const convertedBelow = (layer: Lando3SourceLayer) =>
    converted.filter((known) => landofileLayerRank(known) < landofileLayerRank(lando3TargetLayer(layer)))
      .length;
  const sorted = [...sources].sort(
    (a, b) => lando3SourceLayerOrder(a.layer) - lando3SourceLayerOrder(b.layer),
  );
  return [...new Set(sorted.map(({ layer }) => layer))].map((layer) => {
    const prefix = sorted.filter(
      (source) =>
        lando3SourceLayerOrder(source.layer) <= lando3SourceLayerOrder(layer) &&
        convertedBelow(source.layer) === convertedBelow(layer),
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
