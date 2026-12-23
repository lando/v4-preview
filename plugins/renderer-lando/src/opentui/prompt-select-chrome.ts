import { graphemes, truncateToWidth, wrapWordsToWidth } from "../terminal-width.ts";
import type { KeyEventLike, RenderableLike, RendererLike } from "./prompt-driver-types.ts";
import { SELECT_PREVIEW_LAYOUT, type SelectPreviewLayout } from "./select-preview-layout.ts";

/** OpenTUI `TextAttributes.BOLD` — avoid a static `@opentui/core` import. */
export const TEXT_BOLD = 1;

export const selectPanelWidth = (
  renderer: RendererLike,
  maxCols: number = SELECT_PREVIEW_LAYOUT.PANEL_MAX,
): number =>
  Math.max(
    SELECT_PREVIEW_LAYOUT.PANEL_MIN,
    Math.min(maxCols, renderer.width - SELECT_PREVIEW_LAYOUT.PANEL_GUTTER),
  );

export const issueChromeRows = (request: { readonly issue?: string }, width: number): number =>
  request.issue !== undefined && request.issue.length > 0
    ? request.issue.split(/\r?\n/).flatMap((line) => wrapWordsToWidth(line, width)).length + 1
    : 0;

export const splitPromptMessage = (
  message: string,
): { readonly title: string; readonly body: string | undefined } => {
  const newline = message.search(/\r?\n/u);
  if (newline < 0) return { title: message, body: undefined };
  const title = message.slice(0, newline);
  const body = message.slice(newline).replace(/^\r?\n/u, "");
  return { title, body: body.trim().length > 0 ? body : undefined };
};

export const wrapPromptMessageBody = (body: string, width: number, maxLines?: number): readonly string[] => {
  const wrapped = body
    .split(/\r?\n/u)
    .flatMap((line) => (line === "" ? [""] : wrapWordsToWidth(line, width)));
  if (maxLines === undefined || wrapped.length <= maxLines) return wrapped;
  if (maxLines <= 0) return [];
  const head = wrapped.slice(0, maxLines - 1);
  const tail = wrapped[maxLines - 1] ?? "";
  return [...head, truncateToWidth(`${tail}…`, width)];
};

export const messageBodyChromeRows = (message: string, width: number, maxLines?: number): number => {
  const { body } = splitPromptMessage(message);
  if (body === undefined) return 0;
  const lines = wrapPromptMessageBody(body, width, maxLines);
  return lines.length === 0 ? 0 : lines.length + 1;
};

export const printableChar = (key: KeyEventLike): string | undefined => {
  if (key.ctrl === true) return undefined;
  for (const text of [key.sequence, key.name]) {
    if (text !== undefined && graphemes(text).length === 1 && !/\p{Cc}/u.test(text)) return text;
  }
  return undefined;
};

export const selectFilterStatus = (query: string, matches: number, total: number, width: number): string => {
  if (query === "") return truncateToWidth(`Type to filter (${total})`, width);
  const suffix = ` ${matches}/${total} ${width >= 32 ? "Esc clears" : "Esc"}`;
  const prefix = "Filter: ";
  return truncateToWidth(
    `${prefix}${truncateToWidth(query, Math.max(1, width - prefix.length - suffix.length))}${suffix}`,
    width,
  );
};

export type PreviewChrome = {
  readonly body: RenderableLike;
  readonly select: RenderableLike;
  readonly preview: RenderableLike;
};

const assertNever = (value: never): never => {
  throw new Error(`Unexpected select preview mode: ${JSON.stringify(value)}`);
};

export const applyMode = (next: SelectPreviewLayout, chrome: PreviewChrome): void => {
  switch (next.mode) {
    case "side":
      chrome.body.flexDirection = "row";
      chrome.preview.visible = true;
      break;
    case "stack":
      chrome.body.flexDirection = "column";
      chrome.preview.visible = true;
      break;
    case "hide":
      chrome.body.flexDirection = "column";
      chrome.preview.visible = false;
      break;
    default:
      assertNever(next.mode);
  }
  chrome.select.width = next.listCols;
  chrome.select.height = next.listRows;
  chrome.preview.width = Math.max(0, next.previewCols);
  chrome.preview.height = Math.max(0, next.previewRows);
};
