/**
 * Error-severity classification for one service log line.
 *
 * Only deliberate severity markers count, read from a line's first
 * {@link SEVERITY_HEAD_CHARS} characters. A structured level field (a top-level JSON
 * key or a logfmt pair) decides by itself when present, so a JSON `info` line whose
 * message mentions `ERROR` is not an error, and a `level` nested inside another value
 * never speaks for the record. Every other line is an error when it carries
 * an upper-case level word, a php-fpm `ALERT:`/`EMERGENCY:` word, PHP's
 * `PHP Fatal error`, or a bracketed lower-case level such as `[error]` or
 * `[core:emerg]`. Coverage is not universal; callers keep recency as the fallback.
 */

const SEVERITY_HEAD_CHARS = 512;

/** Lower-cased level values that mean error or worse in structured fields. */
const ERROR_LEVEL_WORDS = [
  "fatal",
  "error",
  "err",
  "crit",
  "critical",
  "panic",
  "alert",
  "emerg",
  "emergency",
  "severe",
] as const;

/**
 * Structured level fields: the first top-level one in the head decides. MongoDB
 * writes `s` as a one-letter code; pino and bunyan write numeric `level` (50
 * error, 60 fatal); Elasticsearch 8 writes the dotted `log.level` key. `logfmt`
 * marks the keys also read as `key=value` pairs.
 */
const LEVEL_FIELDS: ReadonlyArray<{
  readonly key: string;
  readonly words: ReadonlySet<string>;
  readonly numbers: ReadonlySet<number>;
  readonly logfmt: boolean;
}> = [
  { key: "s", words: new Set(["f", "e"]), numbers: new Set(), logfmt: false },
  { key: "level", words: new Set(ERROR_LEVEL_WORDS), numbers: new Set([50, 60]), logfmt: true },
  { key: "severity", words: new Set(ERROR_LEVEL_WORDS), numbers: new Set(), logfmt: true },
  { key: "lvl", words: new Set(ERROR_LEVEL_WORDS), numbers: new Set(), logfmt: true },
  { key: "log.level", words: new Set(ERROR_LEVEL_WORDS), numbers: new Set(), logfmt: false },
];

const UPPER_LEVEL_WORDS = ["ERROR", "FATAL", "PANIC", "CRITICAL", "SEVERE"] as const;
const COLON_LEVEL_WORDS = ["ALERT", "EMERGENCY"] as const;
const BRACKETED_LEVEL_WORDS = ["error", "crit", "alert", "emerg", "fatal"] as const;
const PHRASES = ["PHP Fatal error"] as const;

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const alternation = (words: ReadonlyArray<string>): string => words.map(escapeRegExp).join("|");

const LEVEL_KEYS: ReadonlySet<string> = new Set(LEVEL_FIELDS.map(({ key }) => key));
const JSON_LEVEL_VALUE = /^(?:"([^"\\]{0,32})"|(-?\d{1,4})(?![\d.]))/u;

/** The index just past the string that opens at `start`, or -1 when the head ends inside it. */
const jsonStringEnd = (head: string, start: number): number => {
  for (let index = start + 1; index < head.length; index += 1) {
    const char = head.charCodeAt(index);
    if (char === 0x5c) index += 1;
    else if (char === 0x22) return index + 1;
  }
  return -1;
};

const skipJsonSpace = (head: string, start: number): number => {
  let index = start;
  while (index < head.length && " \t\r\n".includes(head.charAt(index))) index += 1;
  return index;
};

/**
 * The first top-level severity field of a JSON object line, read from its head in one pass.
 * Nested objects and arrays are skipped by depth, so `{"context":{"level":"info"},"level":50}`
 * is decided by its own `level`. The record need not be complete within the head.
 */
const topLevelJsonField = (
  head: string,
):
  | { readonly key: string; readonly word: string | undefined; readonly number: string | undefined }
  | undefined => {
  let depth = 0;
  let expectKey = false;
  for (let index = head.indexOf("{"); index !== -1 && index < head.length; index += 1) {
    const char = head.charAt(index);
    if (char === '"') {
      const end = jsonStringEnd(head, index);
      if (end === -1) return undefined;
      if (depth === 1 && expectKey) {
        expectKey = false;
        const key = head.slice(index + 1, end - 1);
        const colon = skipJsonSpace(head, end);
        if (head.charAt(colon) !== ":") return undefined;
        const value = skipJsonSpace(head, colon + 1);
        const scalar = LEVEL_KEYS.has(key) ? JSON_LEVEL_VALUE.exec(head.slice(value)) : null;
        if (scalar !== null) return { key, word: scalar[1], number: scalar[2] };
        index = value - 1;
      } else index = end - 1;
    } else if (char === "{" || char === "[") {
      depth += 1;
      expectKey = depth === 1;
    } else if (char === "}" || char === "]") {
      depth -= 1;
      if (depth === 0) return undefined;
    } else if (char === "," && depth === 1) expectKey = true;
  }
  return undefined;
};

// No nested quantifiers: each pattern runs in time linear in the 512-character head.
const LOGFMT_FIELD = new RegExp(
  `(?:^|[ \\t])(${alternation(LEVEL_FIELDS.filter(({ logfmt }) => logfmt).map(({ key }) => key))})="?([A-Za-z]{1,16})`,
  "u",
);
const MARKER = new RegExp(
  [
    `(?<![A-Za-z0-9_])(?:${alternation(UPPER_LEVEL_WORDS)})(?![A-Za-z0-9_])`,
    `(?<![A-Za-z0-9_])(?:${alternation(COLON_LEVEL_WORDS)}):`,
    alternation(PHRASES),
    `\\[(?:[A-Za-z0-9_]{1,32}:)?(?:${alternation(BRACKETED_LEVEL_WORDS)})\\]`,
  ].join("|"),
  "u",
);

const fieldDecides = (key: string | undefined, word: string | undefined, number: string | undefined) => {
  const field = LEVEL_FIELDS.find((candidate) => candidate.key === key);
  if (field === undefined) return false;
  return word === undefined ? field.numbers.has(Number(number)) : field.words.has(word.toLowerCase());
};

/** Whether a log line carries an error, fatal, or worse severity marker. */
export const isErrorSeverityLine = (line: string): boolean => {
  const head = line.slice(0, SEVERITY_HEAD_CHARS);
  if (head.trimStart().startsWith("{")) {
    const field = topLevelJsonField(head);
    if (field !== undefined) return fieldDecides(field.key, field.word, field.number);
  }
  const pair = LOGFMT_FIELD.exec(head);
  if (pair !== null) return fieldDecides(pair[1], pair[2], undefined);
  return MARKER.test(head);
};
