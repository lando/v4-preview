import { landofileLayerRank } from "@lando/sdk/landofile";
import type { ConfigTranslateOutput, ConfigTranslateResult } from "@lando/sdk/schema";
import { type Lando3Source, lando3TargetLayer } from "./contract.ts";

/** Complete the outputs of the sources one conversion read, which are the only files it may replace. */
export const completeLando3CommitSet = (
  converted: readonly Lando3Source[],
  planned: readonly ConfigTranslateOutput[],
  overConvertedFiles: boolean,
): Pick<ConfigTranslateResult, "outputs" | "deletions"> => {
  // With nothing converted below, an empty plan means lowering failed: completion must not write or delete.
  // Above converted layers it means the file changes nothing, and its legacy bytes must still go.
  if (planned.length === 0 && !overConvertedFiles) return { outputs: [], deletions: [] };

  const outputs = [...planned];
  for (const { layer, sourceId } of converted) {
    const targetLayer = lando3TargetLayer(layer);
    // Empty deltas still replace legacy bytes; the recipe file is removed instead.
    if (layer !== "recipe" && !outputs.some((output) => output.targetLayer === targetLayer)) {
      outputs.push({ targetLayer, fragment: {}, sourceIds: [sourceId] });
    }
  }
  return {
    outputs: outputs.sort((a, b) => landofileLayerRank(a.targetLayer) - landofileLayerRank(b.targetLayer)),
    deletions: converted
      .filter(({ layer }) => layer === "recipe")
      .map(({ sourceId }) => ({
        sourceId,
        reason: "Folded into .lando.dist.yml; the legacy recipe layer is no longer loaded.",
      })),
  };
};
