import { helpStyle } from "./help-style";

export type HelpRow = {
  readonly term: string;
  readonly summary?: string;
  /** The other names a command answers to, drawn as `(app:start)` after the summary. */
  readonly aside?: string;
};

export type HelpSection = {
  readonly title: string;
  readonly intro?: string;
  readonly rows: readonly HelpRow[];
};

/** One help page as data. Only `renderHelpPage` decides spacing, wrapping, and color. */
export type HelpPage = {
  readonly title?: string;
  readonly summary?: string;
  /** One line saying the command is destructive and how it asks. */
  readonly destructive?: string;
  /** One line saying what the typed token runs and why. */
  readonly resolution?: string;
  readonly usage?: string;
  readonly sections: readonly HelpSection[];
  readonly footer: readonly string[];
  /** Something is wrong and the reader should see it, so these are never dimmed. */
  readonly notices?: readonly string[];
};

type HelpPageLayout = {
  readonly styled: boolean;
  /** Terminal columns. Leave it out when stdout is not a terminal: every row then stays on one line. */
  readonly width?: number | undefined;
};

/** The secret scanner reads `name: value` as YAML only at a line start, so this marks mid-line text. */
const MID_LINE = "· ";

/** Redact every string on a page, before layout can split a secret across lines. */
export const redactHelpPage = (page: HelpPage, redact: (text: string) => string): HelpPage => {
  // An escape sequence between `token=` and its value would hide the value from the scanner.
  const line = (text: string): string => redact(Bun.stripANSI(text));
  const midLine = (text: string): string => {
    const redacted = line(MID_LINE + text);
    return redacted.startsWith(MID_LINE) ? redacted.slice(MID_LINE.length) : redacted;
  };
  return {
    ...(page.title === undefined ? {} : { title: line(page.title) }),
    ...(page.summary === undefined ? {} : { summary: line(page.summary) }),
    ...(page.destructive === undefined ? {} : { destructive: line(page.destructive) }),
    ...(page.resolution === undefined ? {} : { resolution: line(page.resolution) }),
    ...(page.usage === undefined ? {} : { usage: line(page.usage) }),
    sections: page.sections.map((section) => ({
      title: line(section.title),
      ...(section.intro === undefined ? {} : { intro: line(section.intro) }),
      rows: section.rows.map((row) => ({
        term: line(row.term),
        ...(row.summary === undefined ? {} : { summary: midLine(row.summary) }),
        ...(row.aside === undefined ? {} : { aside: midLine(row.aside) }),
      })),
    })),
    footer: page.footer.map(line),
    ...(page.notices === undefined ? {} : { notices: page.notices.map(line) }),
  };
};

type Paint = (text: string) => string;
type Word = { readonly text: string; readonly paint: Paint; readonly glued: boolean };
type Line = { readonly indent: number; readonly words: readonly Word[] };

const INDENT = 2;
const GAP = 2;
const HANGING_INDENT = 4;
/** Fits nearly every built-in term; a longer one would push its whole section to the right. */
const MAX_TERM_WIDTH = 28;
const MIN_COLUMNS_WIDTH = 50;

/** Words split at spaces, except inside a code span. */
const PROSE = /(?:`[^`]+`|[^ \t\r\n])+/gu;
/** Usage splits between its bracketed groups. */
const USAGE = /(?:\[[^\]]*\]|[^ ])+/gu;
/** A flag, command, or example is copied whole; only a list of names splits, after its commas. */
const TERMS = /[^ ].*?(?:,(?= )|$)/gu;
/** Chinese and Japanese text has no spaces, so it may break between characters. */
const CJK =
  /[\p{Ps}\p{Pi}]*[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}][\p{Pe}\p{Pf}\p{Po}ー]*|(?:(?![\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}]).)+/gu;

const words = (text: string, paint: Paint, pattern: RegExp = PROSE): readonly Word[] =>
  (text.match(pattern) ?? []).flatMap((token) =>
    (pattern !== PROSE || /`|:\/\//u.test(token) ? [token] : (token.match(CJK) ?? [])).map(
      (piece, index) => ({
        text: piece,
        paint,
        glued: index > 0,
      }),
    ),
  );

const wrapWords = (input: readonly Word[], column: number, width: number): readonly Line[] => {
  const available = width - column;
  const lines: Line[] = [];
  let current: Word[] = [];
  let used = 0;
  const flush = (): void => {
    if (current.length > 0) lines.push({ indent: column, words: current });
    current = [];
    used = 0;
  };
  // A code span is kept whole only while it fits on a line of its own.
  const pieces = input.flatMap((word) =>
    Bun.stringWidth(word.text) > width && word.text.includes("`")
      ? word.text
          .split(/[ \t\r\n]+/u)
          .map((text, index) => ({ ...word, text, glued: index === 0 && word.glued }))
      : [word],
  );
  for (const word of pieces) {
    const size = Bun.stringWidth(word.text);
    const gap = used === 0 || word.glued ? 0 : 1;
    if (used > 0 && used + gap + size > available) flush();
    if (size > available) {
      lines.push({ indent: Math.min(column, HANGING_INDENT, Math.max(0, width - size)), words: [word] });
      continue;
    }
    used += (used === 0 ? 0 : gap) + size;
    current.push(word);
  }
  flush();
  return lines;
};

const drawWords = (line: readonly Word[]): string => {
  let text = "";
  let run = "";
  let paint: Paint | undefined;
  for (const word of line) {
    const gap = paint === undefined || word.glued ? "" : " ";
    if (paint === word.paint) run += gap + word.text;
    else {
      text += (paint?.(run) ?? "") + gap;
      run = word.text;
      paint = word.paint;
    }
  }
  return text + (paint?.(run) ?? "");
};

const drawLine = (line: Line): string => " ".repeat(line.indent) + drawWords(line.words);

/** Text on lines of its own, keeping the author's line breaks and indentation. */
const drawText = (text: string, paint: Paint, width: number | undefined): string =>
  text
    .split("\n")
    .flatMap((line) => {
      if (width === undefined || Bun.stringWidth(line) <= width) return line === "" ? "" : paint(line);
      return wrapWords(words(line, paint), line.length - line.trimStart().length, width).map(drawLine);
    })
    .join("\n");

/** A command, flag, or list of names, indented under its heading. */
const drawTerm = (
  term: string,
  paint: Paint,
  { width, pattern }: { readonly width: number | undefined; readonly pattern: RegExp },
): readonly string[] => {
  if (width === undefined || INDENT + Bun.stringWidth(term) <= width)
    return [" ".repeat(INDENT) + paint(term)];
  return wrapWords(words(term, paint, pattern), HANGING_INDENT, width).map((line, index) =>
    drawLine(index === 0 ? { ...line, indent: INDENT } : line),
  );
};

/** Draw a page. Styled and unstyled output are the same text apart from color codes. */
export const renderHelpPage = (page: HelpPage, layout: HelpPageLayout): string => {
  const style = helpStyle(layout.styled);
  const normal: Paint = (text) => text;
  const width = layout.width !== undefined && layout.width > 0 ? layout.width : undefined;

  const drawRows = (rows: readonly HelpRow[]): readonly string[] => {
    const stacked = width !== undefined && width < MIN_COLUMNS_WIDTH;
    // On a narrow terminal the descriptions keep at least two thirds of the width.
    const maxTermWidth =
      width === undefined ? MAX_TERM_WIDTH : Math.min(MAX_TERM_WIDTH, Math.floor(width / 3));
    const termWidths = rows.map((row) => Bun.stringWidth(row.term)).filter((size) => size <= maxTermWidth);
    const column = stacked ? HANGING_INDENT : INDENT + Math.max(0, ...termWidths) + GAP;
    return rows.flatMap((row) => {
      const term = drawTerm(row.term, style.cyan, { width, pattern: TERMS });
      const summary = row.summary ?? "";
      const aside = row.aside === undefined ? "" : `(${row.aside})`;
      if (summary === "" && aside === "") return term;
      const padding = column - INDENT - Bun.stringWidth(row.term);
      if (width === undefined) {
        const body = [summary.replace(/\s*\n\s*/gu, " "), style.dim(aside)].filter((part) => part !== "");
        return `${term.join("")}${" ".repeat(Math.max(GAP, padding))}${body.join(" ")}`;
      }
      const body = [...words(summary, normal), ...words(aside, style.dim)];
      const lines = wrapWords(body, column, width);
      const [first, ...rest] = lines;
      return first !== undefined && !stacked && padding >= GAP && first.indent === column
        ? [`${term.join("")}${" ".repeat(padding)}${drawWords(first.words)}`, ...rest.map(drawLine)]
        : [...term, ...lines.map(drawLine)];
    });
  };

  const text = (value: string | undefined, paint: Paint): readonly string[] =>
    value === undefined || value === "" ? [] : [drawText(value, paint, width)];

  return [
    ...text(page.title, style.bold),
    ...text(page.summary, normal),
    ...text(page.destructive, normal),
    ...text(page.resolution, style.dim),
    ...(page.usage === undefined
      ? []
      : [[style.dim("USAGE"), ...drawTerm(page.usage, style.cyan, { width, pattern: USAGE })].join("\n")]),
    ...page.sections.map((section) =>
      [style.dim(section.title), ...text(section.intro, normal), ...drawRows(section.rows)].join("\n"),
    ),
    ...page.footer.flatMap((note) => text(note, style.dim)),
    ...(page.notices ?? []).flatMap((notice) => text(notice, normal)),
  ].join("\n\n");
};
