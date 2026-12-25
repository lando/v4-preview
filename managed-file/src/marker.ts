import { sha256Hex } from "@lando/sdk/digest";
import type { FileFormat } from "@lando/sdk/schema";
import { Predicate } from "effect";
import { formatMarkerLine, lineSpans, parseMarkerLine } from "./block-fence.ts";

export {
  appendBlock,
  composeBlock,
  containsBlockFence,
  findBlock,
  insertBlock,
  locateBlockSpan,
  normalizeBlockText,
  parseBlockMeta,
  removeBlock,
  replaceBlock,
  spliceBlock,
} from "./block-fence.ts";

const JSON_MARKER_KEY = "x-lando-generated";

export type ParsedFileMarker =
  | { readonly kind: "none" }
  | {
      readonly kind: "found";
      readonly marker: string;
      readonly owner?: string;
      readonly sha256?: string;
      readonly bodyWithoutMarker: string;
    };

/** The line-comment prefix for a format, or `null` when it has none. */
export const commentPrefix = (format: FileFormat): string | null => {
  switch (format) {
    case "json":
      return null;
    case "javascript":
    case "typescript":
      return "//";
    case "text":
    case "env":
    case "yaml":
    case "landofile":
      return "#";
    default: {
      const unreachable: never = format;
      return unreachable;
    }
  }
};

const ensureTrailingNewline = (text: string): string =>
  text.endsWith("\n") ? text : `${text}${text.includes("\r\n") ? "\r\n" : "\n"}`;

const markerLineIndex = (format: FileFormat, lines: ReadonlyArray<string>): number => {
  if (format === "text" && lines[0] === "---") {
    const closing = lines.findIndex((line, index) => index > 0 && line === "---");
    if (closing >= 0) return closing + 1;
  }
  return lines.findIndex((line) => line.trim() !== "");
};

const tryParseJsonObject = (text: string): Record<string, unknown> | null => {
  try {
    const parsed: unknown = JSON.parse(text);
    return Predicate.isObject(parsed) ? parsed : null;
  } catch (cause) {
    if (cause instanceof SyntaxError) return null;
    throw cause;
  }
};

/** Compose full on-disk content for `file` mode with optional self-describing owner + digest metadata. */
export const composeFileContent = (
  format: FileFormat,
  marker: string,
  body: string,
  meta?: { readonly owner?: string; readonly includeDigest?: boolean },
): string => {
  const prefix = commentPrefix(format);
  const normalized = ensureTrailingNewline(body);
  if (prefix === null) {
    const parsed = tryParseJsonObject(body);
    if (parsed !== null) {
      const { [JSON_MARKER_KEY]: _existing, ...rest } = parsed;
      const cleanBody = `${JSON.stringify(rest, null, 2)}\n`;
      const markerValue =
        meta?.owner === undefined && !meta?.includeDigest
          ? marker
          : {
              marker,
              ...(meta?.owner === undefined ? {} : { owner: meta.owner }),
              ...(meta?.includeDigest ? { sha256: sha256Hex(cleanBody) } : {}),
            };
      return `${JSON.stringify({ ...rest, [JSON_MARKER_KEY]: markerValue }, null, 2)}\n`;
    }
    return normalized;
  }
  const digest = meta?.includeDigest ? sha256Hex(normalized.replace(/\r\n/gu, "\n")) : undefined;
  const header = formatMarkerLine(prefix, {
    marker,
    ...(meta?.owner === undefined ? {} : { owner: meta.owner }),
    ...(digest === undefined ? {} : { sha256: digest }),
  });
  // Insert the marker without rewriting the body's line endings, so adopting
  // a CRLF file returns its exact original bytes (#3077).
  const spans = lineSpans(normalized);
  const index = markerLineIndex(
    format,
    spans.map((line) => line.text),
  );
  const target = spans[index];
  const last = spans[spans.length - 1];
  const endingSource = target ?? last;
  const ending =
    endingSource !== undefined && normalized.slice(endingSource.start, endingSource.end).endsWith("\r\n")
      ? "\r\n"
      : "\n";
  // Index past the last span is frontmatter-only text: append after it.
  // No non-blank line at all: prepend, after any BOM so it stays first.
  const bom = normalized.startsWith("\uFEFF") ? 1 : 0;
  const offset =
    target === undefined
      ? index >= spans.length
        ? normalized.length
        : bom
      : target.start === 0
        ? bom
        : target.start;
  return `${normalized.slice(0, offset)}${header}${ending}${normalized.slice(offset)}`;
};

export const canCarryFileMarker = (format: FileFormat, content: string): boolean =>
  commentPrefix(format) !== null || tryParseJsonObject(content) !== null;

/** Parse any Lando ownership marker on a file, returning owner, body digest, and exact unmarked bytes. */
export const parseFileMarker = (format: FileFormat, content: string): ParsedFileMarker => {
  const prefix = commentPrefix(format);
  if (prefix === null) {
    const parsed = tryParseJsonObject(content);
    if (parsed === null || !(JSON_MARKER_KEY in parsed)) return { kind: "none" };
    const raw = parsed[JSON_MARKER_KEY];
    const { [JSON_MARKER_KEY]: _removed, ...rest } = parsed;
    const bodyWithoutMarker = `${JSON.stringify(rest, null, 2)}\n`;
    if (typeof raw === "string") {
      return { kind: "found", marker: raw, bodyWithoutMarker };
    }
    if (Predicate.isObject(raw) && typeof raw.marker === "string") {
      return {
        kind: "found",
        marker: raw.marker,
        ...(typeof raw.owner === "string" ? { owner: raw.owner } : {}),
        ...(typeof raw.sha256 === "string" ? { sha256: raw.sha256 } : {}),
        bodyWithoutMarker,
      };
    }
    return { kind: "none" };
  }
  const lines = lineSpans(content);
  const index = markerLineIndex(
    format,
    lines.map((line) => line.text),
  );
  const line = lines[index];
  if (line === undefined) return { kind: "none" };
  const parsed = parseMarkerLine(line.text, prefix);
  if (parsed === null) return { kind: "none" };
  // Preserve leading BOM and exact surrounding line endings (#3521).
  const start = line.start === 0 && content.startsWith("\uFEFF") ? 1 : line.start;
  return {
    kind: "found",
    ...parsed,
    bodyWithoutMarker: content.slice(0, start) + content.slice(line.end),
  };
};

export const hasFileMarker = (format: FileFormat, content: string, marker: string): boolean => {
  const parsed = parseFileMarker(format, content);
  return parsed.kind === "found" && parsed.marker === marker;
};

export const stripFileMarker = (format: FileFormat, content: string, marker: string): string => {
  const parsed = parseFileMarker(format, content);
  if (parsed.kind !== "found" || parsed.marker !== marker) return content;
  return parsed.bodyWithoutMarker;
};
