// Pure ownership-marker and block-fence helpers for `ManagedFileService`. The
// inline marker is the user-facing adoption affordance: deleting it tells Lando
// to stop touching the file. `file` mode writes a first-line marker (per-format
// comment syntax; JSON falls back to an `x-lando-generated` key plus the
// ledger). `block` mode owns only the region between `>>> lando:<id> >>>` and
// `<<< lando:<id> <<<` fences inside a user-owned file.
//
// This module is pure: no Effect runtime, no filesystem. Callers handle IO and
// map any structural failure into `ManagedFileError`.

import type { FileFormat } from "@lando/sdk/schema";
import { Predicate } from "effect";

const MARKER_TAG = "lando-generated";
const JSON_MARKER_KEY = "x-lando-generated";

/** The line-comment prefix for a format, or `null` when it has none. */
export const commentPrefix = (format: FileFormat): string | null => {
  switch (format) {
    case "json":
      return null;
    case "ini":
      return ";";
    case "javascript":
    case "typescript":
      return "//";
    default:
      return "#";
  }
};

const markerLine = (prefix: string, marker: string): string =>
  `${prefix} ${MARKER_TAG}:${marker} — managed by Lando; delete this line to adopt this file.`;

const isMarkerLine = (line: string, marker: string): boolean =>
  new RegExp(`${MARKER_TAG}:${escapeRegExp(marker)}(?=\\s|$)`, "u").test(line);

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const ensureTrailingNewline = (text: string): string => (text.endsWith("\n") ? text : `${text}\n`);

const markerLineIndex = (format: FileFormat, lines: ReadonlyArray<string>): number => {
  if (format === "text" && lines[0] === "---") {
    const closing = lines.findIndex((line, index) => index > 0 && line === "---");
    if (closing >= 0) return closing + 1;
  }
  return lines.findIndex((line) => line.trim() !== "");
};

/**
 * Compose the full on-disk content for `file` mode: a first-line ownership
 * marker plus the rendered body. JSON injects an `x-lando-generated` key when
 * the body is a JSON object; otherwise ownership rests on the ledger.
 */
export const composeFileContent = (format: FileFormat, marker: string, body: string): string => {
  const prefix = commentPrefix(format);
  if (prefix === null) {
    try {
      const parsed = JSON.parse(body) as unknown;
      if (Predicate.isObject(parsed)) {
        return `${JSON.stringify({ ...parsed, [JSON_MARKER_KEY]: marker }, null, 2)}\n`;
      }
    } catch {
      // Not a JSON object — fall through to verbatim.
    }
    return ensureTrailingNewline(body);
  }
  const normalized = ensureTrailingNewline(body);
  const lines = normalized.split(/\r?\n/u);
  const index = markerLineIndex(format, lines);
  if (index > 0) {
    lines.splice(index, 0, markerLine(prefix, marker));
    return lines.join("\n");
  }
  return `${markerLine(prefix, marker)}\n${normalized}`;
};

/** Whether this full-file content shape has a user-removable marker slot. */
export const canCarryFileMarker = (format: FileFormat, content: string): boolean => {
  const prefix = commentPrefix(format);
  if (prefix !== null) return true;
  try {
    return Predicate.isObject(JSON.parse(content));
  } catch {
    return false;
  }
};

/** Whether `content` already carries `file`-mode ownership for `marker`. */
export const hasFileMarker = (format: FileFormat, content: string, marker: string): boolean => {
  const prefix = commentPrefix(format);
  if (prefix === null) {
    try {
      const parsed = JSON.parse(content) as unknown;
      return Predicate.isObject(parsed) && parsed[JSON_MARKER_KEY] === marker;
    } catch {
      return false;
    }
  }
  const lines = content.split(/\r?\n/u);
  const index = markerLineIndex(format, lines);
  return index >= 0 && isMarkerLine(lines[index] ?? "", marker);
};

/** Remove the ownership marker so future applies treat the file as adopted. */
export const stripFileMarker = (format: FileFormat, content: string, marker: string): string => {
  const prefix = commentPrefix(format);
  if (prefix === null) {
    try {
      const parsed = JSON.parse(content) as unknown;
      if (Predicate.isObject(parsed) && JSON_MARKER_KEY in parsed) {
        const { [JSON_MARKER_KEY]: _removed, ...rest } = parsed;
        return `${JSON.stringify(rest, null, 2)}\n`;
      }
    } catch {
      // Not JSON — return unchanged.
    }
    return content;
  }
  const lines = lineSpans(content);
  const index = markerLineIndex(
    format,
    lines.map((line) => line.text),
  );
  const line = lines[index];
  if (!line || !isMarkerLine(line.text, marker)) return content;
  const start = line.start === 0 && content.startsWith("\uFEFF") ? 1 : line.start;
  return content.slice(0, start) + content.slice(line.end);
};

export interface BlockLocation {
  readonly found: boolean;
  /** The managed slice including both fences, when found. */
  readonly slice: string;
  /** Content before the opening fence (no trailing newline collapsing). */
  readonly before: string;
  /** Content after the closing fence. */
  readonly after: string;
}

const fenceOpen = (prefix: string, marker: string): string => `${prefix} >>> lando:${marker} >>>`;
const fenceClose = (prefix: string, marker: string): string => `${prefix} <<< lando:${marker} <<<`;

/** Build the fenced managed region for `block` mode. */
export const composeBlock = (prefix: string, marker: string, body: string): string => {
  const trimmed = body.replace(/\n+$/u, "");
  return `${fenceOpen(prefix, marker)}\n${trimmed}\n${fenceClose(prefix, marker)}`;
};

/** Locate the fenced managed region for `marker` inside `content`. */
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

/** Insert a managed block into a (possibly empty/new) user file. */
export const insertBlock = (existing: string | null, block: string): string => {
  if (existing === null || existing === "") return `${block}\n`;
  const base = existing.endsWith("\n") ? existing : `${existing}\n`;
  return `${base}${block}\n`;
};

/** Replace the located managed region with a new block, preserving surrounding content. */
export const replaceBlock = (location: BlockLocation, block: string): string => {
  const before = location.before === "" ? "" : `${location.before}\n`;
  const after = location.after === "" ? "" : `\n${location.after.replace(/^\n+/u, "")}`;
  return `${before}${block}${after === "" ? "\n" : `${after}\n`}`;
};

/** Remove a managed block (adoption / removal) leaving the surrounding file intact. */
export const removeBlock = (location: BlockLocation): string => {
  const before = location.before.replace(/\n+$/u, "");
  const after = location.after.replace(/^\n+/u, "");
  if (before === "") return after === "" ? "" : `${after}\n`;
  if (after === "") return `${before}\n`;
  return `${before}\n${after}\n`;
};

/** A byte range inside a file, located for an opt-in block write. */
export interface BlockSpan {
  /**
   * `absent` when neither fence occurs, `found` when exactly one opening fence
   * precedes exactly one closing fence, and `malformed` for any other fence
   * arrangement (incomplete, reversed, or duplicated).
   */
  readonly kind: "absent" | "found" | "malformed";
  /** Offset of the opening fence line, or 0 when the block is absent. */
  readonly start: number;
  /** Offset just past the closing fence line's terminator, or 0 when absent. */
  readonly end: number;
  /** Exact fence-to-fence text without the closing line's terminator, when found. */
  readonly text: string;
}

interface LineSpan {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

const lineSpans = (content: string): ReadonlyArray<LineSpan> => {
  const lines: Array<LineSpan> = [];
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

/**
 * Locate the managed block by byte offset for the opt-in ensured-block path.
 * Unlike `findBlock` this reports a malformed fence arrangement instead of
 * treating it as absent, so a half-deleted block never gets a second copy.
 */
export const locateBlockSpan = (prefix: string, marker: string, content: string): BlockSpan => {
  const openLine = fenceOpen(prefix, marker);
  const closeLine = fenceClose(prefix, marker);
  // A leading byte-order mark is outside the block: it survives a splice, and a
  // block that starts right after it is still the file's only content.
  const byteOrderMark = content.startsWith("\uFEFF") ? 1 : 0;
  const lines = lineSpans(content);
  const opens = lines.filter((line) => line.text.trim() === openLine);
  const closes = lines.filter((line) => line.text.trim() === closeLine);
  const absent = { kind: "absent", start: 0, end: 0, text: "" } as const;
  if (opens.length === 0 && closes.length === 0) return absent;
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

/** Whether any line of `content` is one of this marker's reserved fence lines. */
export const containsBlockFence = (prefix: string, marker: string, content: string): boolean => {
  const openLine = fenceOpen(prefix, marker);
  const closeLine = fenceClose(prefix, marker);
  return lineSpans(content).some((line) => {
    const text = line.text.trim();
    return text === openLine || text === closeLine;
  });
};

/** Append a block to file bytes, keeping the existing bytes exactly as written. */
export const appendBlock = (content: string, block: string): string =>
  `${content}${content === "" ? "" : content.endsWith("\n") ? "\n" : "\n\n"}${block}\n`;

/** Replace a located block, copying every byte outside the fences verbatim. */
export const spliceBlock = (content: string, span: BlockSpan, block: string): string =>
  `${content.slice(0, span.start)}${block}\n${content.slice(span.end)}`;

/** Compare block text across line-ending styles without rewriting the file. */
export const normalizeBlockText = (text: string): string => text.replace(/\r\n/gu, "\n");
