import { type TerminalPalette, csi, terminalPalette } from "@lando/renderer/palette";
import {
  type BodyStyleSegment,
  styleBodyFrame,
  styleBodyFrameSegments,
  styleBottomFrame,
} from "./task-tree-frame.ts";

export const PENDING_MARKER = "◌";
/**
 * Completed-with-warnings marker. ASCII on purpose: `⚠` measures one cell but
 * most terminal fonts draw it with emoji presentation, so it overlaps the label
 * and knocks the row out of line with `✓`/`✗`.
 */
export const WARNED_MARKER = "!";
export const INFO_MARKER = "•";
export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

type BodyStyle = {
  readonly start: string;
  readonly end: string;
};

const DIM_DURATION: BodyStyle = { start: csi.dim, end: `${csi.dimReset}${csi.reset}` };
const SETTLED_GLYPHS = ["✓", WARNED_MARKER, INFO_MARKER, "✗", "–"] as const;
const SPINNER_GLYPHS: ReadonlySet<string> = new Set(SPINNER_FRAMES);
const RUNNING_GLYPHS: ReadonlySet<string> = new Set(["·", ...SPINNER_FRAMES]);

const isRunningGlyphRow = (line: string): boolean => {
  if (!line.startsWith("│ ")) return false;
  const rest = line.slice(2);
  const glyph = rest[0];
  return glyph !== undefined && RUNNING_GLYPHS.has(glyph) && rest.startsWith(`${glyph} `);
};

const isSettledGlyphRow = (line: string): boolean =>
  SETTLED_GLYPHS.some((glyph) => line.startsWith(`│ ${glyph} `));

const selectBodyStyle = (line: string, csi: TerminalPalette, cached: boolean): BodyStyle | undefined => {
  if (line.startsWith(`│ ${INFO_MARKER} `)) return DIM_DURATION;
  if (line.startsWith("│ ✗ ")) return { start: csi.red, end: csi.reset };
  if (line.startsWith("│ – ")) return { start: `${csi.dim}${csi.cyan}`, end: `${csi.dimReset}${csi.reset}` };
  if (line.startsWith("│ ✓ ")) return { start: cached ? csi.cyan : csi.green, end: csi.reset };
  if (line.startsWith(`│ ${WARNED_MARKER} `)) return { start: csi.amber, end: csi.reset };
  if (line.startsWith(`│ ${PENDING_MARKER} `)) return { start: csi.amber, end: csi.reset };
  if (line.startsWith("│   ")) return { start: csi.dim, end: `${csi.dimReset}${csi.reset}` };
  if (isRunningGlyphRow(line)) return { start: csi.cyan, end: csi.reset };
  return undefined;
};

const bodyContent = (line: string): string =>
  line.slice(1, line.length > 1 && line.endsWith("│") ? -1 : undefined);

const QUIET_DURATION_SUFFIX = / {2}(?:\d+ms|\d+\.\d+s)$/;

const completedBodySegments = (content: string, style: BodyStyle): ReadonlyArray<BodyStyleSegment> => {
  const match = QUIET_DURATION_SUFFIX.exec(content);
  if (match === null) return [{ text: content, start: style.start, end: style.end }];
  const head = content.slice(0, match.index);
  const duration = content.slice(match.index);
  if (head.trim() === "") return [{ text: content, start: DIM_DURATION.start, end: DIM_DURATION.end }];
  return [
    { text: head, start: style.start, end: style.end },
    { text: duration, start: DIM_DURATION.start, end: DIM_DURATION.end },
  ];
};

const runningBodySegments = (
  content: string,
  style: BodyStyle,
  csi: TerminalPalette,
): ReadonlyArray<BodyStyleSegment> => {
  if (!content.startsWith(" ")) return [{ text: content, start: style.start, end: style.end }];
  const rest = content.slice(1);
  const glyph = rest[0];
  if (glyph === undefined || !SPINNER_GLYPHS.has(glyph) || !rest.startsWith(`${glyph} `)) {
    return [{ text: content, start: style.start, end: style.end }];
  }
  return [
    { text: ` ${glyph}`, start: csi.pink, end: csi.reset },
    { text: rest.slice(glyph.length), start: style.start, end: style.end },
  ];
};

const paintBody = (line: string, style: BodyStyle, settled: boolean, csi: TerminalPalette): string => {
  const content = bodyContent(line);
  const segments = settled ? completedBodySegments(content, style) : runningBodySegments(content, style, csi);
  return styleBodyFrameSegments(line, segments, csi);
};

export const styleFrame = (
  logical: ReadonlyArray<string>,
  color: boolean,
  cachedRows?: ReadonlySet<number>,
): ReadonlyArray<string> => {
  const csi = terminalPalette(color);
  let rowStyle: BodyStyle | undefined;
  let settledRow = false;
  return logical.map((line, index) => {
    if (line.startsWith("╭─")) {
      rowStyle = undefined;
      settledRow = false;
      return `${csi.pink}╭─${csi.reset}${csi.bold}${line.slice(2)}${csi.reset}`;
    }
    if (line.startsWith("╰─")) {
      rowStyle = undefined;
      settledRow = false;
      return styleBottomFrame(line, csi);
    }
    const selected = selectBodyStyle(line, csi, cachedRows?.has(index) === true);
    if (selected !== undefined) {
      rowStyle = selected;
      settledRow = isSettledGlyphRow(line);
      return paintBody(line, selected, settledRow, csi);
    }
    if (line.startsWith("│") && rowStyle !== undefined) {
      return paintBody(line, rowStyle, settledRow, csi);
    }
    rowStyle = undefined;
    settledRow = false;
    return line.startsWith("│") ? styleBodyFrame(line, csi.cyan, csi.reset, csi) : line;
  });
};
