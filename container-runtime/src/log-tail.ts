/**
 * The one owner of bounded service log snapshots: the `logTail` of a failed
 * start and the short tail of a restart notice.
 *
 * Callers redact the joined block first, then split it into lines, then bound
 * it ({@link redactedLogTail} does all three in that order). Bounding keeps the
 * head of an over-long line, where structured loggers put the severity and the
 * message, selects error-severity lines before the newest lines so a fatal line
 * followed by many shutdown lines survives, renders the kept lines in source
 * order, and replaces each run of left-out lines with one in-band
 * `[lando omitted N lines]` entry. Markers count toward both caps in every pass.
 *
 * The snapshot is redacted again downstream, per line and as one joined block.
 * A head cut therefore never ends inside a secret construct: each cut line is a
 * fixed point of the redactor that produced the input, so later redaction
 * cannot mask the cut marker or swallow the lines after it.
 */
import { LOG_LINE_TRUNCATED_MARKER } from "@lando/sdk/log-follow";
import { type Redactor, createRedactor, findOpenSecretConstruct } from "@lando/sdk/secrets";
import { isErrorSeverityLine } from "./log-severity.ts";

export interface LogTailBudget {
  readonly maxEntries: number;
  readonly maxChars: number;
  readonly maxLineChars: number;
}

export interface BoundedLogTail {
  readonly lines: string[];
  readonly truncated: boolean;
}

/** A failed start's `logTail`. */
export const SERVICE_LOG_TAIL_REPORT: LogTailBudget = { maxEntries: 50, maxChars: 4000, maxLineChars: 1000 };
/** The tail quoted in a restart notice. */
export const SERVICE_LOG_TAIL_NOTICE: LogTailBudget = { maxEntries: 5, maxChars: 600, maxLineChars: 240 };

/** ENOSPC alone can mean storage exhaustion; require a watch-specific signal on the same line. */
export const indicatesWatchLimitExhaustion = (lines: readonly string[]): boolean =>
  lines.some(
    (line) =>
      /system limit for number of file watchers reached/iu.test(line) ||
      (/\binotify(?:\b|_)/iu.test(line) &&
        /\b(?:ENOSPC|errno[:=\s]+28|no space left on device)\b/iu.test(line)),
  );

const MAX_CUT_BACKOFFS = 8;
const CUT_DELIMITERS = new Set([" ", "\t", ",", ";", "{", "[", "(", "&", "?"].map((c) => c.charCodeAt(0)));

type LineRedactor = Pick<Redactor, "redactString">;

let patternRedactor: LineRedactor | undefined;
const defaultRedactor = (): LineRedactor => {
  patternRedactor ??= createRedactor("secrets");
  return patternRedactor;
};

/** The largest end at or below `maxChars` that does not split a surrogate pair. */
const surrogateSafeEnd = (line: string, maxChars: number): number => {
  const last = line.charCodeAt(maxChars - 1);
  return last >= 0xd800 && last <= 0xdbff ? maxChars - 1 : maxChars;
};

/** Drop the token that ends at `end`, so the head ends just after a delimiter. */
const previousDelimiterEnd = (line: string, end: number): number => {
  let index = end - 1;
  while (index > 0 && !CUT_DELIMITERS.has(line.charCodeAt(index - 1))) index -= 1;
  return Math.max(index, 0);
};

/**
 * Keep at most `maxChars` UTF-16 units of a line's head and mark the cut with
 * {@link LOG_LINE_TRUNCATED_MARKER}. The cut never splits a surrogate pair. It
 * backs off before any secret construct it would leave open, so the result is
 * a fixed point of the `redactor` passed (by default the pattern-layer secrets
 * redactor that later output boundaries apply) that still ends with the
 * marker; the redactor may only mask a value the cut left partial.
 */
export const truncateLogLine = (
  line: string,
  maxChars: number,
  redactor: LineRedactor = defaultRedactor(),
): string => {
  if (line.length <= maxChars) return line;
  let end = surrogateSafeEnd(line, maxChars);
  for (let attempt = 0; attempt < MAX_CUT_BACKOFFS && end > 0; attempt += 1) {
    const open = findOpenSecretConstruct(line.slice(0, end));
    if (open !== undefined) end = open.start;
    const candidate = `${line.slice(0, end)}${LOG_LINE_TRUNCATED_MARKER}`;
    const settled = redactor.redactString(candidate);
    // The redactor is deterministic, so a candidate it leaves unchanged is already a fixed point.
    if (settled === candidate) return settled;
    if (settled.endsWith(LOG_LINE_TRUNCATED_MARKER) && redactor.redactString(settled) === settled)
      return settled;
    end = previousDelimiterEnd(line, end);
  }
  return LOG_LINE_TRUNCATED_MARKER;
};

const omittedLinesEntry = (count: number): string =>
  `[lando omitted ${count} ${count === 1 ? "line" : "lines"}]`;

const markerLength = (gap: number): number => (gap === 0 ? 0 : omittedLinesEntry(gap).length);
const renderedChars = (entries: number, sum: number): number => sum + Math.max(entries - 1, 0);

/** Bound lines already redacted by `redactor` to `budget`. */
export const boundLogTail = (
  lines: ReadonlyArray<string>,
  budget: LogTailBudget,
  redactor: LineRedactor = defaultRedactor(),
): BoundedLogTail => {
  const count = lines.length;
  if (count === 0) return { lines: [], truncated: false };
  const shown = new Map<number, string>();
  const display = (index: number): string => {
    const known = shown.get(index);
    if (known !== undefined) return known;
    const cut = truncateLogLine(lines[index] ?? "", budget.maxLineChars, redactor);
    shown.set(index, cut);
    return cut;
  };
  // Kept source indexes in ascending order, and the size of the full rendering.
  const picked: number[] = [];
  let entries = 1;
  let sum = markerLength(count);

  /** Keep `index` when `fits` accepts the rendering that results. */
  const tryPick = (
    index: number,
    fits: (next: { readonly entries: number; readonly sum: number; readonly trailing: number }) => boolean,
  ): boolean => {
    let at = picked.length;
    while (at > 0 && (picked[at - 1] ?? -1) > index) at -= 1;
    const before = picked[at - 1] ?? -1;
    const after = picked[at] ?? count;
    const left = index - before - 1;
    const right = after - index - 1;
    const nextEntries = entries - 1 + (left > 0 ? 1 : 0) + (right > 0 ? 1 : 0) + 1;
    const nextSum =
      sum -
      markerLength(after - before - 1) +
      markerLength(left) +
      markerLength(right) +
      display(index).length;
    const trailing = count - 1 - (at === picked.length ? index : (picked.at(-1) ?? -1));
    if (!fits({ entries: nextEntries, sum: nextSum, trailing })) return false;
    picked.splice(at, 0, index);
    entries = nextEntries;
    sum = nextSum;
    return true;
  };
  const withinCaps = (next: { readonly entries: number; readonly sum: number }) =>
    next.entries <= budget.maxEntries && renderedChars(next.entries, next.sum) <= budget.maxChars;

  // Error lines take at most half of each cap. The run after the newest error
  // line is excluded from that half: the recency pass fills it from the end.
  const halfEntries = Math.floor(budget.maxEntries / 2);
  const halfChars = Math.floor(budget.maxChars / 2);
  for (let index = count - 1; index >= 0; index -= 1) {
    if (!isErrorSeverityLine(lines[index] ?? "")) continue;
    const fits = tryPick(index, (next) => {
      const trailing = next.trailing > 0 ? 1 : 0;
      const ownEntries = next.entries - trailing;
      const ownSum = next.sum - markerLength(next.trailing);
      return withinCaps(next) && ownEntries <= halfEntries && renderedChars(ownEntries, ownSum) <= halfChars;
    });
    if (!fits) break;
  }
  for (let index = count - 1; index >= 0; index -= 1) {
    if (picked.includes(index)) continue;
    if (!tryPick(index, withinCaps)) break;
  }

  const out: string[] = [];
  let truncated = false;
  let previous = -1;
  for (const index of [...picked, count]) {
    const gap = index - previous - 1;
    if (gap > 0) {
      out.push(omittedLinesEntry(gap));
      truncated = true;
    }
    if (index < count) {
      const line = display(index);
      if (line !== lines[index]) truncated = true;
      out.push(line);
    }
    previous = index;
  }
  return { lines: out, truncated };
};

/** Redact the joined block, split it into lines, then bound it. */
export const redactedLogTail = (
  lines: ReadonlyArray<string>,
  redactor: LineRedactor,
  budget: LogTailBudget,
): BoundedLogTail =>
  lines.length === 0
    ? { lines: [], truncated: false }
    : boundLogTail(redactor.redactString(lines.join("\n")).split("\n"), budget, redactor);
