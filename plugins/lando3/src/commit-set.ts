import { landofileLayerRank } from "@lando/sdk/landofile";
import type {
  ConfigTranslateDocumentSetInput,
  ConfigTranslateOutput,
  ConfigTranslateResult,
} from "@lando/sdk/schema";
import { lando3TargetLayer } from "./contract.ts";
import { isAppRootLando3Layer, sourceLayerForDocument } from "./detect.ts";

export const completeLando3CommitSet = (
  input: ConfigTranslateDocumentSetInput,
  planned: readonly ConfigTranslateOutput[],
): Pick<ConfigTranslateResult, "outputs" | "deletions"> => {
  // With nothing converted below, an empty plan means lowering failed: completion must not write or delete.
  // Above converted layers it means the selected file changes nothing, and its legacy bytes must still go.
  if (planned.length === 0 && input.currentLowerV4Fragments.length === 0)
    return { outputs: [], deletions: [] };

  const selected = input.documents.filter(
    (document) =>
      isAppRootLando3Layer(document) &&
      (input.mode === "full" || input.selectedSourceIds.includes(document.sourceId)),
  );
  const outputs = [...planned];
  for (const document of selected) {
    const sourceLayer = sourceLayerForDocument(document);
    const targetLayer = lando3TargetLayer(sourceLayer);
    // Empty deltas still replace legacy bytes; the recipe file is removed instead.
    if (sourceLayer !== "recipe" && !outputs.some((output) => output.targetLayer === targetLayer)) {
      outputs.push({ targetLayer, fragment: {}, sourceIds: [document.sourceId] });
    }
  }
  return {
    outputs: outputs.sort((a, b) => landofileLayerRank(a.targetLayer) - landofileLayerRank(b.targetLayer)),
    deletions: selected
      .filter((document) => sourceLayerForDocument(document) === "recipe")
      .map(({ sourceId }) => ({
        sourceId,
        reason: "Folded into .lando.dist.yml; the legacy recipe layer is no longer loaded.",
      })),
  };
};
