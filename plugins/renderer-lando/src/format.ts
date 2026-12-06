import { type TerminalPalette, terminalPalette } from "@lando/renderer/palette";
import {
  formatLockWaitNotice,
  isLockWaitEvent,
  renderPlainLine,
  warningNoticeText,
} from "@lando/sdk/renderer";
import type { LandoEvent } from "@lando/sdk/services";
import { truncateToWidth, wrapWordsToWidth } from "./terminal-width.ts";

export * from "@lando/sdk/renderer";

const renderNotice = (
  body: string,
  severity: "info" | "warn",
  columns: number | undefined,
  csi: TerminalPalette,
): string => {
  const label = severity === "info" ? "INFO" : "WARNING";
  const accent = severity === "info" ? csi.cyan : csi.amber;
  const terminalWidth = columns !== undefined && Number.isFinite(columns) ? Math.trunc(columns) : 80;
  const width = Math.max(1, Math.min(100, terminalWidth - 1));
  const paragraphs = body.split(/\r?\n/u);

  if (width < label.length + 3) {
    return [
      `${accent}${csi.bold}${truncateToWidth(label, width)}${csi.reset}`,
      ...paragraphs.flatMap((paragraph) => wrapWordsToWidth(paragraph, width)),
    ].join("\n");
  }

  const lines = paragraphs.flatMap((paragraph) => wrapWordsToWidth(paragraph, width - 2));
  return [
    `${accent}${csi.bold}╭─ ${label}${csi.reset}`,
    ...lines.map((line) => `${accent}│${csi.reset} ${line}`),
    `${accent}╰─${csi.reset}`,
  ].join("\n");
};

export const renderLandoLine = (
  event: LandoEvent,
  decorated: boolean,
  terminalColumns: number | undefined,
  color: boolean,
): string | null => {
  if (decorated && (event._tag === "message.info" || event._tag === "message.warn")) {
    const body = event._tag === "message.warn" ? warningNoticeText(event) : Reflect.get(event, "body");
    return renderNotice(
      typeof body === "string" ? body : "",
      event._tag === "message.info" ? "info" : "warn",
      terminalColumns,
      terminalPalette(color),
    );
  }
  // Reminders stay one quiet line; only the first notice of a wait gets a box.
  if (decorated && isLockWaitEvent(event) && !event.reminder)
    return renderNotice(formatLockWaitNotice(event), "warn", terminalColumns, terminalPalette(color));
  return renderPlainLine(event);
};
