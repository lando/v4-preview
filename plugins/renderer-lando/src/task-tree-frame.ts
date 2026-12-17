/**
 * Left-rail framing helpers for the task-tree painter. Every width, truncation,
 * and wrap decision is measured in terminal display cells and split on grapheme
 * boundaries via the shared primitive, so CJK and emoji content stays readable
 * at any width — including below 60 columns.
 */
import type { TerminalPalette } from "@lando/renderer/palette";
import { displayWidth, graphemes, takeWidth, truncateToWidth } from "./terminal-width.ts";

const DEFAULT_TERMINAL_COLUMNS = 80;

const normalizeTerminalColumns = (terminalColumns: number | undefined): number =>
  terminalColumns === undefined ? DEFAULT_TERMINAL_COLUMNS : Math.max(1, Math.trunc(terminalColumns));

// A one-word Hangul/Han/Hiragana/Katakana fragment narrow enough to read as an awkward continuation orphan.
const SHORT_CJK_FRAGMENT = /^[\p{Script=Hangul}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+$/u;
const ORPHAN_MAX_CELLS = 4;

const isShortCjkOrphan = (token: string): boolean =>
  token.length > 0 && displayWidth(token) <= ORPHAN_MAX_CELLS && SHORT_CJK_FRAGMENT.test(token);

/**
 * Pull the previous word onto the final line when that line is only a short CJK
 * fragment, so a semantic tail is never stranded alone — but only when the two
 * still fit the budget, the preceding line keeps at least one word, and the
 * pulled token is itself no wider than the short-orphan threshold. ASCII
 * tails never match, so ordinary wrapping is untouched.
 */
const rebalanceCjkOrphan = (lines: ReadonlyArray<string>, budget: number): ReadonlyArray<string> => {
  if (lines.length < 2) return lines;
  const last = lines[lines.length - 1] ?? "";
  if (last.includes(" ") || !isShortCjkOrphan(last)) return lines;
  const prevWords = (lines[lines.length - 2] ?? "").split(" ");
  if (prevWords.length < 2) return lines;
  const previous = prevWords[prevWords.length - 1] ?? "";
  if (displayWidth(previous) > ORPHAN_MAX_CELLS) return lines;
  const combined = `${previous} ${last}`;
  if (displayWidth(combined) > budget) return lines;
  return [...lines.slice(0, -2), prevWords.slice(0, -1).join(" "), combined];
};

const splitContentToWidth = (content: string, width: number): ReadonlyArray<string> => {
  const budget = Math.max(1, width);
  if (displayWidth(content) <= budget) return [content];
  const words = content.split(/(\s+)/).filter((part) => part.length > 0);
  const lines: string[] = [];
  let current = "";
  const pushCurrent = (): void => {
    if (current.length === 0) return;
    lines.push(current.trimEnd());
    current = "";
  };
  for (const word of words) {
    if (displayWidth(current) + displayWidth(word) <= budget) {
      current += word;
      continue;
    }
    if (current.trim().length > 0) pushCurrent();
    let remaining = word.trimStart();
    while (displayWidth(current) + displayWidth(remaining) > budget) {
      const available = Math.max(1, budget - displayWidth(current));
      const [head, rest] = takeWidth(remaining, available);
      if (head === "") {
        if (current.length > 0) {
          pushCurrent();
          continue;
        }
        const parts = graphemes(remaining);
        current += parts[0] ?? "";
        remaining = parts.slice(1).join("");
        pushCurrent();
        continue;
      }
      current += head;
      remaining = rest;
      pushCurrent();
    }
    current += remaining;
  }
  if (current.trim().length > 0) lines.push(current.trimEnd());
  const wrapped = lines.length === 0 ? [takeWidth(content, budget)[0]] : lines;
  return rebalanceCjkOrphan(wrapped, budget);
};

const capLine = (left: string, text: string, width: number): string => {
  const maxTextWidth = Math.max(1, width - displayWidth(left) - 1);
  const fittedText = truncateToWidth(text, maxTextWidth);
  return `${left} ${fittedText}`;
};

const bodyLine = (text: string): string => `│ ${text}`;

export const wrapFrameLines = (
  lines: ReadonlyArray<string>,
  terminalColumns: number | undefined,
): ReadonlyArray<string> => {
  const columns = normalizeTerminalColumns(terminalColumns);
  const framed = lines.flatMap((line) => {
    if (line.startsWith("╭─")) return [capLine("╭─", line.slice(2).trim(), columns)];
    if (line.startsWith("╰─")) return [capLine("╰─", line.slice(2).trim(), columns)];
    if (line.startsWith("│")) {
      const hangingIndent = line.startsWith("│    ") ? "  " : "";
      const content = line.slice(1).trimStart();
      const contentWidth = Math.max(1, columns - 2 - displayWidth(hangingIndent));
      return splitContentToWidth(content, contentWidth).map((segment) =>
        bodyLine(`${hangingIndent}${segment}`),
      );
    }
    return splitContentToWidth(line, Math.max(1, columns - 2)).map((segment) => bodyLine(segment));
  });
  return framed.map((line) => takeWidth(line, columns)[0]);
};

export type BodyStyleSegment = {
  readonly text: string;
  readonly start: string;
  readonly end: string;
};

const bodyChrome = (
  line: string,
  csi: TerminalPalette,
): { readonly rail: string; readonly content: string; readonly trailingFrame: string } => {
  const hasTrailingFrame = line.length > 1 && line.endsWith("│");
  return {
    rail: line.slice(0, 1),
    content: line.slice(1, hasTrailingFrame ? -1 : undefined),
    trailingFrame: hasTrailingFrame ? `${csi.pink}│${csi.reset}` : "",
  };
};

export const styleBodyFrame = (
  line: string,
  styleStart: string,
  styleEnd: string,
  csi: TerminalPalette,
): string => {
  const { content } = bodyChrome(line, csi);
  return styleBodyFrameSegments(line, [{ text: content, start: styleStart, end: styleEnd }], csi);
};

export const styleBodyFrameSegments = (
  line: string,
  segments: ReadonlyArray<BodyStyleSegment>,
  csi: TerminalPalette,
): string => {
  const { rail, trailingFrame } = bodyChrome(line, csi);
  const painted = segments.map((segment) => `${segment.start}${segment.text}${segment.end}`).join("");
  return `${csi.pink}${rail}${csi.reset}${painted}${trailingFrame}`;
};

export const styleBottomFrame = (line: string, csi: TerminalPalette): string => {
  let trailingFrameStart = line.length;
  if (line.endsWith("╯")) {
    trailingFrameStart -= 1;
    while (trailingFrameStart > 2 && line[trailingFrameStart - 1] === "─") trailingFrameStart -= 1;
  }
  const content = line.slice(2, trailingFrameStart);
  const trailingFrame = line.slice(trailingFrameStart);
  const styledTrailingFrame = trailingFrame.length === 0 ? "" : `${csi.pink}${trailingFrame}${csi.reset}`;
  return `${csi.pink}${line.slice(0, 2)}${csi.reset}${csi.dim}${content}${csi.dimReset}${csi.reset}${styledTrailingFrame}`;
};
