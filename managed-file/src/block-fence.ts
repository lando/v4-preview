import { sha256Hex } from "@lando/sdk/digest";

export interface MarkerMeta {
  readonly marker: string;
  readonly owner?: string;
  readonly sha256?: string;
}

const MARKER_TAG = "lando-generated";

const encodeMetaValue = (value: string): string => encodeURIComponent(value);
const decodeMetaValue = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch (cause) {
    if (cause instanceof URIError) return value;
    throw cause;
  }
};

export const formatMarkerLine = (prefix: string, meta: MarkerMeta): string => {
  const ownerPart = meta.owner === undefined ? "" : ` owner=${encodeMetaValue(meta.owner)}`;
  const hashPart = meta.sha256 === undefined ? "" : ` sha256=${meta.sha256}`;
  return `${prefix} ${MARKER_TAG}:${meta.marker}${ownerPart}${hashPart} — managed by Lando; delete this line to adopt this file.`;
};

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

export const parseMarkerLine = (line: string, prefix?: string): MarkerMeta | null => {
  const trimmed = line.trim();
  const lead = prefix === undefined ? "(?:#|//|;)\\s+" : `${escapeRegExp(prefix)}\\s+`;
  const match = new RegExp(
    `^${lead}${MARKER_TAG}:(\\S+)(?:\\s+owner=(\\S+))?(?:\\s+sha256=([a-f0-9]{64}))?(?:\\s|$)`,
    "u",
  ).exec(trimmed);
  if (match === null || match[1] === undefined) return null;
  return {
    marker: match[1],
    ...(match[2] === undefined ? {} : { owner: decodeMetaValue(match[2]) }),
    ...(match[3] === undefined ? {} : { sha256: match[3] }),
  };
};

export interface BlockLocation {
  readonly found: boolean;
  readonly slice: string;
  readonly before: string;
  readonly after: string;
}

const fenceOpen = (prefix: string, marker: string): string => `${prefix} >>> lando:${marker} >>>`;
const fenceClose = (prefix: string, marker: string): string => `${prefix} <<< lando:${marker} <<<`;

export const composeBlock = (
  prefix: string,
  marker: string,
  body: string,
  meta?: { readonly owner?: string; readonly includeDigest?: boolean },
): string => {
  const trimmed = body.replace(/(?:\r?\n)+$/u, "");
  if (meta?.owner === undefined && !meta?.includeDigest) {
    return `${fenceOpen(prefix, marker)}\n${trimmed}\n${fenceClose(prefix, marker)}`;
  }
  const digest = meta.includeDigest ? sha256Hex(trimmed.replace(/\r\n/gu, "\n")) : undefined;
  const header = formatMarkerLine(prefix, {
    marker,
    ...(meta.owner === undefined ? {} : { owner: meta.owner }),
    ...(digest === undefined ? {} : { sha256: digest }),
  });
  return `${fenceOpen(prefix, marker)}\n${header}\n${trimmed}\n${fenceClose(prefix, marker)}`;
};

export const parseBlockMeta = (
  slice: string,
): { readonly meta: MarkerMeta | null; readonly innerBody: string } => {
  const lines = slice.split(/\r?\n/u);
  if (lines.length < 2) return { meta: null, innerBody: "" };
  const bodyLines = lines.slice(1, -1);
  const first = bodyLines[0];
  if (first !== undefined) {
    const parsed = parseMarkerLine(first);
    if (parsed !== null) {
      return { meta: parsed, innerBody: bodyLines.slice(1).join("\n") };
    }
  }
  return { meta: null, innerBody: bodyLines.join("\n") };
};

export const findBlock = (prefix: string, marker: string, content: string): BlockLocation => {
  const lines = content.split(/\r?\n/u);
  const openLine = fenceOpen(prefix, marker);
  const closeLine = fenceClose(prefix, marker);
  const start = lines.findIndex((line) => line.trim() === openLine);
  if (start === -1) return { found: false, slice: "", before: content, after: "" };
  const end = lines.findLastIndex((line, idx) => idx > start && line.trim() === closeLine);
  if (end === -1) return { found: false, slice: "", before: content, after: "" };
  return {
    found: true,
    slice: lines.slice(start, end + 1).join("\n"),
    before: lines.slice(0, start).join("\n"),
    after: lines.slice(end + 1).join("\n"),
  };
};

export const insertBlock = (existing: string | null, block: string): string => {
  if (existing === null || existing === "") return `${block}\n`;
  const base = existing.endsWith("\n") ? existing : `${existing}\n`;
  return `${base}${block}\n`;
};

export const replaceBlock = (location: BlockLocation, block: string): string => {
  const before = location.before === "" ? "" : `${location.before}\n`;
  const after = location.after === "" ? "" : `\n${location.after.replace(/^\n+/u, "")}`;
  return `${before}${block}${after === "" ? "\n" : `${after}\n`}`;
};

export const removeBlock = (location: BlockLocation): string => {
  const before = location.before.replace(/\n+$/u, "");
  const after = location.after.replace(/^\n+$/u, "").replace(/^\n+/u, "");
  if (before === "") return after === "" ? "" : `${after}\n`;
  if (after === "") return `${before}\n`;
  return `${before}\n${after}\n`;
};

export interface BlockSpan {
  readonly kind: "absent" | "found" | "malformed";
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

export interface LineSpan {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

export const lineSpans = (content: string): ReadonlyArray<LineSpan> => {
  const lines: LineSpan[] = [];
  let start = 0;
  while (start < content.length) {
    const newline = content.indexOf("\n", start);
    const end = newline === -1 ? content.length : newline + 1;
    const raw = content.slice(start, newline === -1 ? content.length : newline);
    lines.push({ start, end, text: raw.endsWith("\r") ? raw.slice(0, -1) : raw });
    start = end;
  }
  return lines;
};

export const locateBlockSpan = (prefix: string, marker: string, content: string): BlockSpan => {
  const openLine = fenceOpen(prefix, marker);
  const closeLine = fenceClose(prefix, marker);
  const byteOrderMark = content.startsWith("\uFEFF") ? 1 : 0;
  const lines = lineSpans(content);
  const opens = lines.filter((line) => line.text.trim() === openLine);
  const closes = lines.filter((line) => line.text.trim() === closeLine);
  if (opens.length === 0 && closes.length === 0) return { kind: "absent", start: 0, end: 0, text: "" };
  const [open] = opens;
  const [close] = closes;
  if (opens.length !== 1 || closes.length !== 1 || open === undefined || close === undefined) {
    const first = open ?? close;
    return { kind: "malformed", start: first?.start ?? 0, end: first?.end ?? 0, text: "" };
  }
  if (open.start > close.start) {
    return { kind: "malformed", start: close.start, end: open.end, text: "" };
  }
  const start = open.start === 0 ? byteOrderMark : open.start;
  return {
    kind: "found",
    start,
    end: close.end,
    text: content.slice(start, close.end).replace(/\r?\n$/u, ""),
  };
};

export const containsBlockFence = (prefix: string, marker: string, content: string): boolean => {
  const openLine = fenceOpen(prefix, marker);
  const closeLine = fenceClose(prefix, marker);
  return lineSpans(content).some((line) => {
    const text = line.text.trim();
    return text === openLine || text === closeLine;
  });
};

export const appendBlock = (content: string, block: string): string =>
  `${content}${content === "" ? "" : content.endsWith("\n") ? "\n" : "\n\n"}${block}\n`;

export const spliceBlock = (content: string, span: BlockSpan, block: string): string =>
  `${content.slice(0, span.start)}${block}\n${content.slice(span.end)}`;

export const normalizeBlockText = (text: string): string => text.replace(/\r\n/gu, "\n");
