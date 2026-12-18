/** `lando stop` result rendering. */
import type { StopAppResult } from "@lando/sdk/app";
import { type UiDocument, uiVerdict } from "@lando/sdk/ui";
import { type RenderContext, renderUiResult } from "../renderer-boundary";
import { lifecycleLine, teardownLine, unchangedLine } from "./service-summary";
import { shutdownServiceRows } from "./shutdown-summary";

export const buildStopAppDocument = (result: StopAppResult): UiDocument => {
  const kept = result.servicesKeptRunning;
  const notes = kept === undefined || kept.length === 0 ? [] : [`Still running: ${kept.join(", ")}`];
  if (result.runtimeState === "idle" && result.servicesStopped.length === 0) {
    return uiVerdict({
      title: `Stopped ${result.app}`,
      tone: "info",
      variant: "compact",
      subtitle: "runtime idle · nothing was running",
      notes,
      footer: "0 services stopped",
    });
  }
  if (result.outcome === "unchanged") {
    const alreadyStopped = [
      ...new Set(
        (result.containers ?? []).flatMap((container) =>
          container.action === "already-stopped" ? [String(container.service)] : [],
        ),
      ),
    ];
    return uiVerdict({
      title: `Unchanged · ${result.app}`,
      tone: "info",
      ...(alreadyStopped.length === 0 ? { variant: "compact" as const } : {}),
      rows: alreadyStopped.map((service) => ({
        label: service,
        tone: "skipped" as const,
        value: "already stopped",
      })),
      notes: alreadyStopped.length === 0 ? ["Nothing was running.", ...notes] : notes,
      footer: "0 services stopped",
    });
  }
  const rows = shutdownServiceRows(result.servicesStopped, result.shutdownObservations, result.containers);
  return uiVerdict({
    title: `Stopped ${result.app}`,
    tone: "ok",
    rows: rows.map((label) => ({ label, tone: "ok" as const, value: "stopped" })),
    notes,
    footer: `${result.servicesStopped.length} ${result.servicesStopped.length === 1 ? "service" : "services"} stopped`,
  });
};

export const renderPlainStopAppResult = (result: StopAppResult): string => {
  const kept = result.servicesKeptRunning;
  let line: string;
  if (result.runtimeState === "idle" && result.servicesStopped.length === 0) {
    line = `${result.outcome ?? "stopped"}: ${result.app} (runtime idle; nothing was running)`;
  } else if (result.outcome === "unchanged") {
    const alreadyStopped = [
      ...new Set(
        (result.containers ?? []).flatMap((container) =>
          container.action === "already-stopped" ? [String(container.service)] : [],
        ),
      ),
    ];
    line =
      alreadyStopped.length === 0
        ? unchangedLine(result.app)
        : lifecycleLine("unchanged", result.app, `already stopped: ${alreadyStopped.join(", ")}`);
  } else {
    line = teardownLine(
      "stopped",
      result.app,
      shutdownServiceRows(result.servicesStopped, result.shutdownObservations, result.containers),
    );
  }
  return kept === undefined || kept.length === 0 ? line : `${line}; still running: ${kept.join(", ")}`;
};

export const renderStopAppResult = (result: StopAppResult, ctx?: RenderContext): string =>
  renderUiResult(buildStopAppDocument(result), ctx, () => renderPlainStopAppResult(result));
