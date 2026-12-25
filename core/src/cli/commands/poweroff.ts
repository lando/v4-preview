import {
  type PoweroffAppResult,
  type PoweroffError,
  type PoweroffOptions,
  type PoweroffResult,
  PoweroffResultSchema,
  type PoweroffServices,
  PoweroffStopError,
  poweroff,
  poweroffSteps,
  shownScratchApps,
} from "@lando/engine/operations/poweroff";
import { hostProcessLabel, notStoppedMessage } from "@lando/engine/runtime/host-maintenance";
import { type UiDocument, type UiRow, uiVerdict, worstUiTone } from "@lando/sdk/ui";
import { type RenderContext, renderUiResult } from "../renderer-boundary";
import { countFooter } from "./panel-counts";

export {
  type PoweroffError,
  type PoweroffOptions,
  type PoweroffResult,
  PoweroffResultSchema,
  type PoweroffServices,
  PoweroffStopError,
  poweroff,
};

/** What poweroff asks before it deletes these scratch apps. */
export const scratchDeletionQuestion = (ids: ReadonlyArray<string>) => {
  const { shown, more } = shownScratchApps(ids);
  const one = ids.length === 1;
  return {
    message: [
      `Power off and delete ${one ? "this scratch app and its data" : `these ${ids.length} scratch apps and their data`}?`,
      ...shown.map((id) => `  ${id}`),
      ...(more === 0 ? [] : [`  and ${more} more; run \`lando scratch:list\` to see them all`]),
      `Pass --keep-scratch to keep ${one ? "it" : "them"}.`,
    ].join("\n"),
    steps: poweroffSteps(ids),
    alternative: "or pass --keep-scratch to delete no scratch app",
  };
};

const outcomeText: Record<PoweroffAppResult["outcome"], string> = {
  stopped: "stopped",
  unchanged: "nothing to stop",
  destroyed: "destroyed",
  skipped: "skipped",
};

const labelApp = (app: PoweroffAppResult, duplicates: ReadonlySet<string>): string =>
  duplicates.has(app.appId) && app.appRoot !== "" ? `${app.appId} (${app.appRoot})` : app.appId;

export const buildPoweroffDocument = (result: PoweroffResult): UiDocument => {
  const ids = result.apps.map((app) => app.appId);
  const duplicates = new Set(ids.filter((id, index) => ids.indexOf(id) !== index));
  const rows: UiRow[] = result.apps.map((app) => {
    const hook = app.landofileEvents;
    const label = labelApp(app, duplicates);
    if (hook?.status === "failed") {
      return {
        label,
        tone: "error",
        value: `${outcomeText[app.outcome]} (${hook.event} failed)`,
        detail: hook.stepFailure.message.replace(/\s*\r?\n\s*/gu, " "),
        remedy: hook.stepFailure.remediation.replace(/\s*\r?\n\s*/gu, " "),
      };
    }
    if (app.outcome === "skipped") {
      return {
        label,
        tone: "skipped",
        value: "skipped",
        ...(app.reason === undefined ? {} : { detail: app.reason }),
      };
    }
    if (app.outcome === "unchanged") {
      return { label, tone: "skipped", value: "nothing to stop" };
    }
    return {
      label,
      tone: "ok",
      value: app.outcome === "destroyed" ? "scratch destroyed" : "stopped",
    };
  });
  for (const process of result.backgroundServices.notStopped)
    rows.push({
      label: "background service",
      tone: "warn",
      value: "still running",
      detail: hostProcessLabel(process),
      remedy: "End it, then run `lando poweroff` again.",
    });
  const notes: string[] = [];
  if (result.apps.length === 0) notes.push("No Lando apps to power off.");
  if (result.keptGlobalApp) notes.push("Kept global app running.");
  if (
    result.keptScratchApps > 0 &&
    !result.apps.some((app) => app.kind === "scratch" && app.outcome === "skipped")
  ) {
    const plural = result.keptScratchApps === 1 ? "" : "s";
    notes.push(`Kept ${result.keptScratchApps} scratch app${plural} running.`);
  }
  if (result.backgroundServices.stopped.length > 0) notes.push("Stopped Lando's background services.");
  const tone = rows.length === 0 ? "info" : worstUiTone(rows.map((row) => row.tone ?? "info"));
  return uiVerdict({
    title: "Poweroff",
    tone,
    rows,
    notes,
    ...countFooter(result.apps.length, "app", " processed"),
  });
};

export const renderPlainPoweroffResult = (result: PoweroffResult): string => {
  const ids = result.apps.map((app) => app.appId);
  const duplicates = new Set(ids.filter((id, index) => ids.indexOf(id) !== index));
  const lines: string[] = [];
  // An app whose post-step failed is reported only on its failure line, never as a plain success.
  const clean = result.apps.filter((app) => app.landofileEvents?.status !== "failed");
  const poweredOff = clean.filter((app) => app.outcome === "stopped");
  const unchanged = clean.filter((app) => app.outcome === "unchanged");
  const destroyed = clean.filter((app) => app.outcome === "destroyed");
  if (poweredOff.length > 0)
    lines.push(`Powered off: ${poweredOff.map((app) => labelApp(app, duplicates)).join(", ")}`);
  if (unchanged.length > 0)
    lines.push(`Nothing to stop: ${unchanged.map((app) => labelApp(app, duplicates)).join(", ")}`);
  if (destroyed.length > 0)
    lines.push(`Destroyed scratch apps: ${destroyed.map((app) => labelApp(app, duplicates)).join(", ")}`);
  for (const app of result.apps) {
    if (app.outcome === "skipped" && app.reason !== undefined)
      lines.push(`Skipped ${labelApp(app, duplicates)}: ${app.reason}`);
    const hook = app.landofileEvents;
    if (hook?.status !== "failed") continue;
    const { message, remediation } = hook.stepFailure;
    const label = app.appRoot === "" ? app.appId : `${app.appId} (${app.appRoot})`;
    lines.push(
      `${label}: ${outcomeText[app.outcome]}, but ${hook.event} failed. ${message} ${remediation}`.replace(
        /\s*\r?\n\s*/gu,
        " ",
      ),
    );
  }
  if (lines.length === 0) lines.push("No Lando apps to power off.");
  if (result.keptGlobalApp) lines.push("kept global app running");
  if (
    result.keptScratchApps > 0 &&
    !result.apps.some((app) => app.kind === "scratch" && app.outcome === "skipped")
  ) {
    const plural = result.keptScratchApps === 1 ? "" : "s";
    lines.push(`kept ${result.keptScratchApps} scratch app${plural} running`);
  }
  if (result.backgroundServices.stopped.length > 0) lines.push("Stopped Lando's background services");
  const problem = notStoppedMessage(result.backgroundServices, "lando poweroff");
  if (problem !== undefined) lines.push(`Warning: ${problem}`);
  return lines.join("\n");
};

export const renderPoweroffResult = (result: PoweroffResult, ctx?: RenderContext): string =>
  renderUiResult(buildPoweroffDocument(result), ctx, () => renderPlainPoweroffResult(result));
