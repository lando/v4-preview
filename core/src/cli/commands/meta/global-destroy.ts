import type { GlobalDestroyResult } from "@lando/engine/operations/global-destroy";
import { uiVerdict } from "@lando/sdk/ui";
import { type RenderContext, renderUiResult } from "../../renderer-boundary";
import { builtImageCleanupLines, teardownLine, volumesTrailer } from "../service-summary";
import { shutdownServiceRows } from "../shutdown-summary";

export const renderGlobalDestroyResult = (result: GlobalDestroyResult, ctx?: RenderContext): string => {
  const rows = shutdownServiceRows(result.servicesDestroyed, result.shutdownObservations);
  const trailer = volumesTrailer(result.dataVolumesRemoved, result.cacheVolumesRemoved);
  const imageNotes = builtImageCleanupLines(result.builtImages, "--purge");
  const unchanged = result.outcome === "unchanged";
  return renderUiResult(
    uiVerdict({
      title: unchanged ? `Unchanged · ${result.app}` : `Destroyed ${result.app}`,
      tone: unchanged ? "info" : "ok",
      ...(unchanged ? { subtitle: "nothing to destroy" } : { subtitle: trailer }),
      rows: rows.map((label) => ({ label, tone: "ok" as const, value: "removed" })),
      ...(imageNotes.length === 0 ? {} : { notes: imageNotes }),
      footer: unchanged
        ? "0 services destroyed"
        : `${result.servicesDestroyed.length} ${result.servicesDestroyed.length === 1 ? "service" : "services"} destroyed`,
    }),
    ctx,
    () => [teardownLine(result.outcome, result.app, rows, trailer), ...imageNotes].join("\n"),
  );
};
