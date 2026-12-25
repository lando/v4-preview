/**
 * JSON string literals inside free text, read as the text they encode.
 *
 * A log line often carries a document inside a JSON string, where a line break
 * is `\n` and a quote is `\"`. The grammar reads the decoded text and maps each
 * result back to the escapes it came from, so only the masked bytes change.
 */

const BACKSLASH = 92;
const LOWER_U = 117;
const LINE_BREAK = /[\r\n]/u;

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

export interface JsonLiteral {
  /** Where its encoded content starts and ends in the containing text. */
  readonly start: number;
  readonly end: number;
  readonly decoded: string;
  /** The offset in the containing text where the decoded unit at `index` is written. */
  readonly sourceOffset: (index: number) => number;
}

const isEscaped = (text: string, index: number, floor: number): boolean => {
  let start = index;
  while (start > floor && text.charCodeAt(start - 1) === BACKSLASH) start -= 1;
  return (index - start) % 2 === 1;
};

const nextQuote = (text: string, from: number): number => {
  let index = text.indexOf('"', from);
  while (index !== -1 && isEscaped(text, index, from)) index = text.indexOf('"', index + 1);
  return index;
};

const decodeLiteral = (text: string, start: number, end: number): JsonLiteral | undefined => {
  const parts: string[] = [];
  // One entry per escape: decoded units from `decodedAt[i]` on are written from `sourceAt[i]` on.
  const decodedAt: number[] = [0];
  const sourceAt: number[] = [start];
  let length = 0;
  let cursor = start;
  for (let slash = text.indexOf("\\", start); slash !== -1 && slash < end; ) {
    parts.push(text.slice(cursor, slash));
    length += slash - cursor;
    let unit = SIMPLE_ESCAPES[text.charAt(slash + 1)];
    cursor = slash + 2;
    if (unit === undefined) {
      const digits = text.slice(cursor, cursor + 4);
      if (text.charCodeAt(slash + 1) !== LOWER_U || !/^[0-9a-f]{4}$/iu.test(digits)) return undefined;
      unit = String.fromCharCode(Number.parseInt(digits, 16));
      cursor += 4;
    }
    if (cursor > end) return undefined;
    parts.push(unit);
    decodedAt.push(length, length + 1);
    sourceAt.push(slash, cursor);
    length += 1;
    slash = text.indexOf("\\", cursor);
  }
  parts.push(text.slice(cursor, end));
  return {
    start,
    end,
    decoded: parts.join(""),
    sourceOffset: (index) => {
      let low = 0;
      let high = decodedAt.length - 1;
      while (low < high) {
        const middle = (low + high + 1) >> 1;
        if ((decodedAt[middle] ?? 0) <= index) low = middle;
        else high = middle - 1;
      }
      return (sourceAt[low] ?? start) + index - (decodedAt[low] ?? 0);
    },
  };
};

const OPENS_AFTER = /[\s[{(,:=]/u;
const CLOSES_BEFORE = /[\s\]}),:;.]/u;

/** Text between two strings, `"a" like C:\\new "b"`: the quotes around it belong to the strings beside it. */
const isBetweenStrings = (text: string, opener: number, closer: number): boolean =>
  opener > 0 &&
  closer + 1 < text.length &&
  !OPENS_AFTER.test(text.charAt(opener - 1)) &&
  !CLOSES_BEFORE.test(text.charAt(closer + 1));

/**
 * Every single-line literal in `text` that holds an escape and passes `accepts`.
 * Each quote is tried as an opener, so a stray quote earlier on the line cannot
 * hide the literals after it. Only text around a backslash is read.
 */
export const jsonLiterals = (text: string, accepts: (source: string) => boolean): JsonLiteral[] => {
  const literals: JsonLiteral[] = [];
  let opener = -1;
  let cursor = 0;
  for (let slash = text.indexOf("\\"); slash !== -1; slash = text.indexOf("\\", cursor)) {
    const quote = slash === cursor ? -1 : text.slice(cursor, slash).lastIndexOf('"');
    if (quote !== -1) opener = cursor + quote;
    if (opener === -1) {
      cursor = slash + 2;
      continue;
    }
    const closer = nextQuote(text, slash);
    if (closer === -1) break;
    const source = text.slice(opener + 1, closer);
    if (!isBetweenStrings(text, opener, closer) && !LINE_BREAK.test(source) && accepts(source)) {
      const literal = decodeLiteral(text, opener + 1, closer);
      if (literal !== undefined) literals.push(literal);
    }
    opener = closer;
    cursor = closer + 1;
  }
  return literals;
};

/** Spell `text` as it is written inside a JSON string. */
export const encodeInLiteral = (text: string): string => JSON.stringify(text).slice(1, -1);
