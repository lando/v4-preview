import { landofileLayerRank } from "@lando/sdk/landofile";
import type { ConfigTranslateOutput, ConfigTranslateResult } from "@lando/sdk/schema";
import { type Lando3Source, lando3TargetLayer } from "./contract.ts";

/** Complete the outputs of the sources one conversion read, which are the only files it may replace. */
export const completeLando3CommitSet = (
  converted: readonly Lando3Source[],
  planned: readonly ConfigTranslateOutput[],
  isBlocked: boolean,
): Pick<ConfigTranslateResult, "outputs" | "deletions"> => {
  // A file with nothing to say in Lando 4 still loses its legacy bytes. One that failed to convert keeps them.
  if (planned.length === 0 && isBlocked) return { outputs: [], deletions: [] };

  const outputs = [...planned];
  for (const { layer, sourceId, hasComments } of converted) {
    const targetLayer = lando3TargetLayer(layer);
    // An empty delta still replaces the Lando 3 file. The recipe file goes away, so it gets one only for its comments.
    if (
      (layer !== "recipe" || hasComments) &&
      !outputs.some((output) => output.targetLayer === targetLayer)
    ) {
      outputs.push({ targetLayer, fragment: {}, sourceIds: [sourceId] });
    }
  }
  return {
    outputs: outputs.sort((a, b) => landofileLayerRank(a.targetLayer) - landofileLayerRank(b.targetLayer)),
    deletions: converted
      .filter(({ layer }) => layer === "recipe")
      .map(({ sourceId }) => ({
        sourceId,
        reason: outputs.some(({ targetLayer }) => targetLayer === "dist")
          ? "Folded into .lando.dist.yml; the legacy recipe layer is no longer loaded."
          : "The legacy recipe layer has no converted settings and is no longer loaded.",
      })),
  };
};
