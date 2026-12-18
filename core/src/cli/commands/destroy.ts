/** `lando destroy` result rendering. */
import type { DestroyAppResult } from "@lando/sdk/app";
import { type UiDocument, uiVerdict } from "@lando/sdk/ui";
import { type RenderContext, renderUiResult } from "../renderer-boundary";
import { builtImageCleanupLines, teardownLine, unchangedLine, volumesTrailer } from "./service-summary";
import { shutdownServiceRows } from "./shutdown-summary";

const destroyLine = (result: DestroyAppResult): string => {
  if (result.outcome === "unchanged") return unchangedLine(result.app);
  const trailer = volumesTrailer(
    result.dataVolumesRemoved,
    result.cacheVolumesRemoved,
    result.snapshotsRemoved,
  );
  if (result.servicesDestroyed.length === 0 && result.snapshotsRemoved > 0)
    return `destroyed: ${result.app} (${trailer})`;
  return teardownLine(
    "destroyed",
    result.app,
    shutdownServiceRows(result.servicesDestroyed, result.shutdownObservations, result.containers),
    trailer,
  );
};

export const buildDestroyAppDocument = (result: DestroyAppResult): UiDocument => {
  const imageNotes = builtImageCleanupLines(result.builtImages);
  const skippedNotes = (result.skipped ?? []).map(({ resource, reason }) => `Kept ${resource}: ${reason}.`);
  const trailer = volumesTrailer(
    result.dataVolumesRemoved,
    result.cacheVolumesRemoved,
    result.snapshotsRemoved,
  );
  const rows = shutdownServiceRows(result.servicesDestroyed, result.shutdownObservations, result.containers);
  const unchanged = result.outcome === "unchanged";
  return uiVerdict({
    title: unchanged ? `Unchanged · ${result.app}` : `Destroyed ${result.app}`,
    tone: unchanged ? "info" : skippedNotes.length > 0 ? "warn" : "ok",
    ...(unchanged && imageNotes.length === 0 && skippedNotes.length === 0
      ? { variant: "compact" as const }
      : {}),
    ...(unchanged ? { subtitle: "nothing to destroy" } : { subtitle: trailer }),
    rows: rows.map((label) => ({ label, tone: "ok" as const, value: "removed" })),
    notes: [...imageNotes, ...skippedNotes.map((text) => ({ text, tone: "warn" as const }))],
    footer: unchanged
      ? "0 services destroyed"
      : `${result.servicesDestroyed.length} ${result.servicesDestroyed.length === 1 ? "service" : "services"} destroyed`,
  });
};

export const renderPlainDestroyAppResult = (result: DestroyAppResult): string => {
  const imageNotes = builtImageCleanupLines(result.builtImages);
  const skippedNotes = (result.skipped ?? []).map(({ resource, reason }) => `Kept ${resource}: ${reason}.`);
  return [destroyLine(result), ...imageNotes, ...skippedNotes].join("\n");
};

export const renderDestroyAppResult = (result: DestroyAppResult, ctx?: RenderContext): string =>
  renderUiResult(buildDestroyAppDocument(result), ctx, () => renderPlainDestroyAppResult(result));
