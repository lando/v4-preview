/**
 * Shared terminal layout primitives for the default `lando` renderer's grouped
 * summary surfaces (plans, info, diagnostics). Unlike the task-tree painter's
 * internal helpers, these are CJK/wide-character aware and wrap at any width so
 * narrow terminals stay readable.
 *
 * The painter (`task-tree-tail.ts`) keeps its own width helpers because it pins
 * byte-for-byte first-paint frames; this module is the reusable seam for static
 * result summaries that are rendered once with no cursor accounting.
 */

import { type TerminalPalette, csi } from "./palette.ts";

const ESC = String.fromCharCode(27);
const ansiPattern = new RegExp(`${ESC}\\[[0-9;]*[A-Za-z]`, "g");
const osc8Pattern = new RegExp(`${ESC}\\]8;.*?(?:${ESC}\\\\|\\x07)`, "g");

/** Strip CSI/SGR and OSC 8 sequences so width math sees only visible glyphs. */
export const stripAnsi = (text: string): string => text.replace(osc8Pattern, "").replace(ansiPattern, "");

export const hasC0OrDel = (value: string): boolean => {
  for (const ch of value) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined && (cp <= 0x1f || cp === 0x7f)) return true;
  }
  return false;
};

/**
 * Show terminal controls in untrusted text as `\uXXXX` so a value cannot move the cursor,
 * recolor, or hide output. Tabs and line breaks stay: layout splits lines on `\n` and `\r`.
 */
export const escapeTerminalControls = (text: string): string =>
  text.replace(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: match terminal controls intentionally.
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu,
    (control) => `\\u${control.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

const isSafeHref = (href: string): boolean =>
  href.length > 0 &&
  (href.startsWith("https://") || href.startsWith("http://") || href.startsWith("file://")) &&
  !hasC0OrDel(href);

/**
 * Wrap `text` in OSC 8 ST hyperlinks when `href` is a safe http(s) or file URL.
 * The visible label is unchanged; unsupported schemes stay plain text. The
 * label is already-painted output (SGR dim/tone from the summary painters), so
 * only the target is validated; a caller linking raw untrusted text screens it
 * with {@link hasC0OrDel} first.
 */
export const hyperlink = (text: string, href: string): string => {
  if (!isSafeHref(href)) return text;
  const terminator = `${ESC}\\`;
  return `${ESC}]8;;${href}${terminator}${text}${ESC}]8;;${terminator}`;
};

const isHttpUrl = (url: string): boolean => url.startsWith("https://") || url.startsWith("http://");

const OSC8_PREFIX = `${ESC}]8;`;
const OSC8_ST = `${ESC}\\`;
const OSC8_BEL = "\x07";

const OSC8_CLOSE = [`${OSC8_PREFIX};${OSC8_ST}`, `${OSC8_PREFIX};${OSC8_BEL}`] as const;

/** End index of an OSC 8 sequence starting at `start`, or undefined if none. */
const osc8SequenceEnd = (text: string, start: number): number | undefined => {
  if (!text.startsWith(OSC8_PREFIX, start)) return undefined;
  const from = start + OSC8_PREFIX.length;
  const st = text.indexOf(OSC8_ST, from);
  const bel = text.indexOf(OSC8_BEL, from);
  let end = -1;
  if (st >= 0) end = st + OSC8_ST.length;
  if (bel >= 0 && (end < 0 || bel + 1 < end)) end = bel + 1;
  return end > start ? end : undefined;
};

/**
 * End index of the OSC 8 span starting at `start`: a lone close sequence ends
 * at itself, an open sequence runs through its label to the next close, and an
 * unterminated open runs to the end of `text`. Undefined when no OSC 8 starts here.
 */
const skipOsc8 = (text: string, start: number): number | undefined => {
  const openEnd = osc8SequenceEnd(text, start);
  if (openEnd === undefined) return undefined;
  if (OSC8_CLOSE.some((close) => text.startsWith(close, start))) return openEnd;
  const close = OSC8_CLOSE.map((seq) => ({ at: text.indexOf(seq, openEnd), length: seq.length }))
    .filter(({ at }) => at >= 0)
    .sort((left, right) => left.at - right.at)[0];
  return close === undefined ? text.length : close.at + close.length;
};

/** Separators around printed endpoints; a prefix of a longer URL is not a token. */
const isUrlTokenBoundary = (ch: string | undefined): boolean => {
  if (ch === undefined) return true;
  const code = ch.codePointAt(0);
  if (code === undefined || code <= 0x20 || code === 0x7f) return true;
  return (
    ch === "," ||
    ch === ";" ||
    ch === "|" ||
    ch === "(" ||
    ch === ")" ||
    ch === "<" ||
    ch === ">" ||
    ch === "{" ||
    ch === "}" ||
    ch === "[" ||
    ch === "]" ||
    ch === '"' ||
    ch === "'"
  );
};

const isWholeEndpointTokenAt = (text: string, index: number, url: string): boolean => {
  if (!text.startsWith(url, index)) return false;
  return isUrlTokenBoundary(text[index - 1]) && isUrlTokenBoundary(text[index + url.length]);
};

/** Wrap whitespace only; ESC starts CSI and must be consumed as a whole sequence. */
const isWrapSoft = (ch: string | undefined): boolean => {
  const code = ch?.codePointAt(0);
  return code !== undefined && code !== 0x1b && (code <= 0x20 || code === 0x7f);
};

/** Box-drawing glyphs `formatSummary` paints around each wrapped field segment. */
const FRAME_GLYPHS = new Set(["│", "╭", "╮", "├", "┤", "╰", "╯", "─"]);

/** End index of a CSI/SGR sequence starting at `start`, or undefined if none. */
const skipCsiAt = (text: string, start: number): number | undefined => {
  if (text.charCodeAt(start) !== 0x1b || text[start + 1] !== "[") return undefined;
  let index = start + 2;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    if ((code >= 48 && code <= 57) || code === 0x3b) {
      index += 1;
      continue;
    }
    if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) return index + 1;
    return undefined;
  }
  return undefined;
};

/**
 * Skip wrap soft runs, CSI, and frame glyphs. These are layout chrome between
 * hard-broken URL fragments, not suffix bytes.
 */
const skipLayoutChromeAt = (text: string, start: number): number => {
  let index = start;
  while (index < text.length) {
    const csiEnd = skipCsiAt(text, index);
    if (csiEnd !== undefined) {
      index = csiEnd;
      continue;
    }
    const ch = text[index];
    if (ch !== undefined && isWrapSoft(ch)) {
      index += 1;
      continue;
    }
    if (ch !== undefined && FRAME_GLYPHS.has(ch)) {
      index += ch.length;
      continue;
    }
    break;
  }
  return index;
};

/**
 * Walk `suffix` against `text` from `start`, skipping wrap soft runs, CSI, and
 * frame glyphs between suffix bytes. True when every suffix byte is found in
 * order and the next real character is a token boundary or the end of `text`.
 */
const matchesWrappedSuffix = (text: string, start: number, suffix: string): boolean => {
  let index = start;
  let taken = 0;
  while (taken < suffix.length) {
    index = skipLayoutChromeAt(text, index);
    if (index >= text.length || text[index] !== suffix[taken]) return false;
    index += 1;
    taken += 1;
  }
  let next = index;
  while (true) {
    const csiEnd = skipCsiAt(text, next);
    if (csiEnd === undefined) break;
    next = csiEnd;
  }
  const ch = text[next];
  return isUrlTokenBoundary(ch) || (ch !== undefined && FRAME_GLYPHS.has(ch));
};

/**
 * True when `url` matched at `index` is the head of a longer known endpoint that
 * a hard wrap cut after it: layout chrome follows, and walking the longer
 * candidate's remaining suffix across later wrap breaks consumes that suffix.
 * A newline before a different whole endpoint is not a wrap.
 */
const isWrappedPrefixOfCandidate = (
  text: string,
  index: number,
  url: string,
  candidates: ReadonlyArray<string>,
): boolean => {
  const after = index + url.length;
  if (skipLayoutChromeAt(text, after) === after) return false;
  return candidates.some((candidate) => {
    if (candidate.length <= url.length || !candidate.startsWith(url)) return false;
    return matchesWrappedSuffix(text, after, candidate.slice(url.length));
  });
};

/**
 * Wrap each known http(s) URL that still appears as a whole token in `text`.
 * Longer endpoints win so a prefix (`:80` vs `:8080`, host vs host:port) cannot
 * nest inside another link. An OSC 8 span already in `text` (open, label, close)
 * is copied whole, never rewritten or re-linked. A URL split by wrapping is left
 * plain so OSC 8 never wraps a partial label, including a head that happens to
 * equal a shorter known endpoint.
 */
export const linkKnownHttpUrls = (text: string, urls: ReadonlyArray<string>): string => {
  const candidates = [...new Set(urls.filter(isHttpUrl))].sort((left, right) => right.length - left.length);
  if (candidates.length === 0) return text;
  let out = "";
  let index = 0;
  while (index < text.length) {
    const oscEnd = skipOsc8(text, index);
    if (oscEnd !== undefined) {
      out += text.slice(index, oscEnd);
      index = oscEnd;
      continue;
    }
    const match = candidates.find((url) => isWholeEndpointTokenAt(text, index, url));
    if (match !== undefined && !isWrappedPrefixOfCandidate(text, index, match, candidates)) {
      out += hyperlink(match, match);
      index += match.length;
      continue;
    }
    out += text[index];
    index += 1;
  }
  return out;
};

/**
 * Width is measured in terminal cells per grapheme cluster, never per code
 * point: `Bun.stringWidth` supplies the cell count (wide CJK and emoji
 * presentation are 2, combining marks and joiners are 0) and `Intl.Segmenter`
 * supplies cluster boundaries so a flag, skin-tone modifier, or ZWJ family is
 * never split by truncation or a hard break. The segmenter is built on first use.
 */
let graphemeSegmenter: Intl.Segmenter | undefined;

const graphemes = (text: string): ReadonlyArray<string> => {
  graphemeSegmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  return Array.from(graphemeSegmenter.segment(text), (entry) => entry.segment);
};

/** Visible terminal width of `text`, counting wide glyphs as 2 and ignoring ANSI. */
export const displayWidth = (text: string): number => Bun.stringWidth(stripAnsi(text));

const ELLIPSIS = "…";

const LINE_BREAKS = /\r\n|\r|\n/gu;

/** True when `text` contains a hard line break that must start a new row. */
export const hasLineBreak = (text: string): boolean => /[\r\n]/u.test(text);

/** Truncate `text` to at most `max` columns, appending an ellipsis when clipped. */
export const truncateToWidth = (input: string, max: number): string => {
  // Truncation targets single-line surfaces (frame titles, footers); a line
  // break there would escape the frame, so it reads as a space.
  const text = input.replace(LINE_BREAKS, " ");
  if (displayWidth(text) <= max) return text;
  if (max <= 1) return ELLIPSIS;
  const budget = max - 1;
  let width = 0;
  let out = "";
  for (const grapheme of graphemes(stripAnsi(text))) {
    const w = displayWidth(grapheme);
    if (width + w > budget) break;
    out += grapheme;
    width += w;
  }
  return `${out}${ELLIPSIS}`;
};

const hardBreakToken = (token: string, width: number): ReadonlyArray<string> => {
  const segments: string[] = [];
  let current = "";
  let currentWidth = 0;
  for (const grapheme of graphemes(token)) {
    const w = displayWidth(grapheme);
    if (currentWidth + w > width && current.length > 0) {
      segments.push(current);
      current = "";
      currentWidth = 0;
    }
    current += grapheme;
    currentWidth += w;
  }
  if (current.length > 0) segments.push(current);
  return segments.length === 0 ? [""] : segments;
};

/** Word-wrap `text` to `width` columns, hard-breaking tokens that cannot fit. */
export const wrapToWidth = (text: string, width: number): ReadonlyArray<string> => {
  if (!hasLineBreak(text)) return wrapLineToWidth(text, width);
  // Each embedded line break starts a new physical row; blank rows are dropped
  // so callers that indent every row never emit whitespace-only lines.
  const lines = text
    .split(LINE_BREAKS)
    .flatMap((line) => (line.trim().length === 0 ? [] : wrapLineToWidth(line, width)));
  return lines.length === 0 ? [""] : lines;
};

const wrapLineToWidth = (text: string, width: number): ReadonlyArray<string> => {
  const budget = Math.max(1, width);
  if (displayWidth(text) <= budget) return [text];
  const tokens = text.split(/\s+/).filter((token) => token.length > 0);
  const lines: string[] = [];
  let current = "";
  for (const token of tokens) {
    const candidate = current.length === 0 ? token : `${current} ${token}`;
    if (displayWidth(candidate) <= budget) {
      current = candidate;
      continue;
    }
    if (current.length > 0) {
      lines.push(current);
      current = "";
    }
    if (displayWidth(token) <= budget) {
      current = token;
      continue;
    }
    const pieces = hardBreakToken(token, budget);
    for (let index = 0; index < pieces.length - 1; index += 1) lines.push(pieces[index] ?? "");
    current = pieces[pieces.length - 1] ?? "";
  }
  if (current.length > 0) lines.push(current);
  return lines.length === 0 ? [""] : lines;
};

const repeat = (glyph: string, count: number): string => glyph.repeat(Math.max(0, count));

/** Narrowest width the summary layouts render at; below this a frame has no room for content. */
export const MIN_SUMMARY_WIDTH = 10;
/** Width assumed when the terminal does not report a usable column count. */
export const DEFAULT_SUMMARY_WIDTH = 80;

/**
 * Resolve a summary width from a reported column count. `undefined`,
 * non-finite, and non-positive counts mean the terminal size is unknown (a
 * detached or zero-sized stdout), so they read as the default, not the minimum.
 */
export const resolveSummaryWidth = (columns: number | undefined): number =>
  Math.max(
    MIN_SUMMARY_WIDTH,
    columns !== undefined && Number.isFinite(columns) && columns > 0 ? columns : DEFAULT_SUMMARY_WIDTH,
  );

/** Minimum width below which box framing is skipped to stay readable. */
export const MIN_BOX_WIDTH = 16 as const;

const capLine = (left: string, title: string, right: string, width: number): string => {
  const innerBudget = Math.max(1, width - displayWidth(left) - displayWidth(right) - 2);
  const fitted = truncateToWidth(title, innerBudget);
  const prefix = `${left} ${fitted} `;
  const fill = width - displayWidth(prefix) - displayWidth(right);
  return `${prefix}${repeat("─", fill)}${right}`;
};

/** Top frame line: `╭─ TITLE ──────╮`. */
export const boxTop = (title: string, width: number): string => capLine("╭─", title, "╮", width);

/** Bottom frame line: `╰─ TITLE ──────╯`, with optionally styled content. */
export const boxBottom = (
  title: string,
  width: number,
  style: ((content: string) => string) | undefined,
  csi: TerminalPalette,
): string => {
  const innerBudget = Math.max(1, width - displayWidth("╰─") - displayWidth("╯") - 2);
  const fitted = truncateToWidth(title, innerBudget);
  const content = style === undefined ? ` ${fitted} ` : style(` ${fitted} `);
  const fill = width - displayWidth(`╰─ ${fitted} `) - displayWidth("╯");
  return `${csi.pink}╰─${csi.reset}${content}${csi.pink}${repeat("─", fill)}╯${csi.reset}`;
};

/** Mid-frame separator: `├─ TITLE ──────┤`. */
export const boxSeparator = (title: string, width: number): string => capLine("├─", title, "┤", width);

/** Body line: `│ text<padding> │`, with pink borders and optionally styled content. */
export const boxBody = (
  text: string,
  width: number,
  style: ((content: string) => string) | undefined,
  csi: TerminalPalette,
): string => {
  const innerWidth = Math.max(1, width - 4);
  const fitted = truncateToWidth(text, innerWidth);
  const padding = repeat(" ", innerWidth - displayWidth(fitted));
  const content = style === undefined ? fitted : style(fitted);
  return `${csi.pink}│${csi.reset} ${content}${padding} ${csi.pink}│${csi.reset}`;
};

export type SummaryTone = "ok" | "warn" | "error" | "info" | "pending" | "skipped";

const TONE_CHIP_TEXT: Record<SummaryTone, string> = {
  ok: "OK",
  warn: "WARN",
  error: "FAIL",
  info: "INFO",
  pending: "WAIT",
  skipped: "SKIP",
};

const TONE_COLOR: Record<SummaryTone, keyof TerminalPalette> = {
  ok: "green",
  warn: "amber",
  error: "red",
  info: "cyan",
  pending: "amber",
  skipped: "dim",
};

/**
 * Status chip whose readable text carries the tone. The chip is plain text;
 * color is applied to the whole line (see {@link paintTone}) so status is never
 * color-only and truncation never clips an escape sequence mid-line.
 */
export const toneChip = (tone: SummaryTone): string => `[${TONE_CHIP_TEXT[tone]}]`;

/** Prefix for a suggested-fix line under a summary row. */
export const REMEDY_ARROW = "↳ ";

/** Pad `text` to `width` columns (display-aware) for aligned label columns. */
export const padEndToWidth = (text: string, width: number): string =>
  `${text}${repeat(" ", width - displayWidth(text))}`;

/**
 * Wrap field values without changing their bytes. Prefer the last ordinary
 * space that fits, leaving that space on the preceding line; oversized tokens
 * are split at the width limit.
 */
const wrapFieldValueToWidth = (value: string, width: number): ReadonlyArray<string> => {
  const budget = Math.max(1, width);
  const lines: string[] = [];
  let remaining = value;
  while (displayWidth(remaining) > budget) {
    let end = 0;
    let used = 0;
    let lastSpaceEnd = 0;
    for (const grapheme of graphemes(remaining)) {
      const graphemeWidth = displayWidth(grapheme);
      if (used + graphemeWidth > budget) break;
      end += grapheme.length;
      used += graphemeWidth;
      if (grapheme === " ") lastSpaceEnd = end;
    }
    const breakAt = lastSpaceEnd > 0 && /\S/u.test(remaining.slice(0, lastSpaceEnd)) ? lastSpaceEnd : end;
    if (breakAt === 0) return [...lines, ...hardBreakToken(remaining, budget)];
    lines.push(remaining.slice(0, breakAt));
    remaining = remaining.slice(breakAt);
  }
  lines.push(remaining);
  return lines;
};

/** Each embedded line break in a field value starts a new physical row. */
const wrapFieldValueLines = (value: string, width: number): ReadonlyArray<string> =>
  value.split(LINE_BREAKS).flatMap((part) => wrapFieldValueToWidth(part, width));

/** Width of the ` : ` separator between a field label and its value. */
const FIELD_SEPARATOR_WIDTH = 3;
/** Fewest columns a value keeps beside its label; a label that leaves less stacks instead. */
const MIN_FIELD_VALUE_WIDTH = 8;

/**
 * Shared label column for a group of fields laid out in `width` columns: the
 * widest label that still leaves {@link MIN_FIELD_VALUE_WIDTH} columns for its
 * value. Wider labels stack over their value (see {@link wrapFieldToWidth})
 * instead of squeezing the column or being split to fit it.
 */
export const fieldLabelWidth = (labels: ReadonlyArray<string>, width: number): number => {
  const cap = width - FIELD_SEPARATOR_WIDTH - MIN_FIELD_VALUE_WIDTH;
  return Math.max(0, ...labels.map(displayWidth).filter((labelWidth) => labelWidth <= cap));
};

/**
 * Stacked field: `label :` on its own line, then the value wrapped across the
 * full field width beneath it. The label is split only when it cannot fit
 * beside its separator at all.
 */
const stackFieldToWidth = (label: string, value: string, width: number): ReadonlyArray<string> => {
  const labels = wrapToWidth(label, Math.max(1, width - 2));
  const lastLabel = labels[labels.length - 1] ?? "";
  return [...labels.slice(0, -1), `${lastLabel} :`, ...wrapFieldValueLines(value, width)];
};

/**
 * Keep the field separator aligned while long values wrap. A label wider than
 * the shared `labelWidth` column stacks over its value rather than being split.
 */
export const wrapFieldToWidth = (
  label: string,
  value: string,
  labelWidth: number,
  width: number,
): ReadonlyArray<string> => {
  if (hasLineBreak(label) || displayWidth(label) > labelWidth) return stackFieldToWidth(label, value, width);
  const prefix = `${padEndToWidth(label, labelWidth)} : `;
  const prefixWidth = displayWidth(prefix);
  if (!/\s/u.test(value) && displayWidth(value) > width - prefixWidth && displayWidth(value) <= width) {
    return [prefix.slice(0, -1), value];
  }
  const values = wrapFieldValueLines(value, width - prefixWidth);
  return [
    `${prefix}${values[0] ?? ""}`,
    ...values.slice(1).map((line) => `${repeat(" ", prefixWidth)}${line}`),
  ];
};

/** ANSI accents for the framed surfaces, mirroring the task-tree cockpit palette. */
export const styleBoxTop = (line: string, csi: TerminalPalette): string =>
  `${csi.bold}${csi.pink}${line}${csi.reset}`;
export const styleBoxBottom = (line: string, csi: TerminalPalette): string =>
  `${csi.cyan}${line}${csi.reset}`;
export const styleBoxFooter = (line: string, csi: TerminalPalette): string =>
  `${csi.dim}${csi.pink}${line}${csi.dimReset}${csi.reset}`;
export const styleBoxSeparator = (line: string, csi: TerminalPalette): string =>
  `${csi.pink}${line}${csi.reset}`;
export const dimText = (text: string): string => `${csi.dim}${text}${csi.dimReset}${csi.reset}`;

/** Color a whole line by tone; skipped/pending read dim so the chip text leads. */
export const paintTone = (tone: SummaryTone, line: string, csi: TerminalPalette): string => {
  const color = csi[TONE_COLOR[tone]];
  return color === csi.dim ? `${csi.dim}${line}${csi.dimReset}${csi.reset}` : `${color}${line}${csi.reset}`;
};

const TONE_GLYPH: Record<SummaryTone, string> = {
  ok: "✓",
  warn: "!",
  error: "✗",
  info: "·",
  pending: "◌",
  skipped: "–",
};

/**
 * Single-cell status glyph matching the task-tree painter. Warn is ASCII `!`
 * because `⚠` renders with emoji presentation in most terminal fonts and
 * spills past its one measured cell.
 */
export const toneGlyph = (tone: SummaryTone): string => TONE_GLYPH[tone];

/** Pink rail/frame chrome shared with the task tree (`╭─`, `│`, `├─`, `╰─`). */
export const paintRail = (text: string, csi: TerminalPalette): string => `${csi.pink}${text}${csi.reset}`;

/** Bold text in the tone color, for a summary title. */
export const paintToneBold = (tone: SummaryTone, text: string, csi: TerminalPalette): string =>
  `${csi.bold}${csi[TONE_COLOR[tone]]}${text}${csi.reset}`;

/** Cyan text, the palette color for commands. */
export const cyanText = (text: string, csi: TerminalPalette): string => `${csi.cyan}${text}${csi.defaultFg}`;

/**
 * Paint backtick-quoted spans cyan across already-wrapped lines. A span that
 * wraps stays painted on its continuation line; backticks stay visible so the
 * text still reads as code without color.
 */
export const paintCodeSpans = (lines: ReadonlyArray<string>, csi: TerminalPalette): ReadonlyArray<string> => {
  let inCode = false;
  return lines.map((line) => {
    let out = inCode ? csi.cyan : "";
    for (const ch of line) {
      if (ch === "`") {
        out += inCode ? `${ch}${csi.defaultFg}` : `${csi.cyan}${ch}`;
        inCode = !inCode;
      } else {
        out += ch;
      }
    }
    return inCode ? `${out}${csi.defaultFg}` : out;
  });
};
