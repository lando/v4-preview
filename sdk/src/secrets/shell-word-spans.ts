/**
 * The rest of a quoted `=` value whose shell word goes on after its closer:
 * `password='abc'"def"`, `password='it'\''s'`.
 *
 * A quote after a closed value is just as often the end of the message or JSON
 * string around it, so a part joins the word only when nothing says otherwise.
 */
import { SENTINEL, countBackslashes, isBlank, isQuoteCode, isWordCode } from "./secret-lexeme.ts";
import type { SecretSpan } from "./secret-spans.ts";

const DOUBLE = 34;
const SINGLE = 39;
const BACKSLASH = 92;
const EQUALS = 61;
const COLON = 58;

/** Ends a word that no quote is holding open. */
const endsWord = (code: number): boolean =>
  Number.isNaN(code) || /[\s,}\]);:?&]/u.test(String.fromCharCode(code));

const isLineBreak = (code: number): boolean => code === 10 || code === 13;

/** What stands between two JSON strings, never a part of a shell word: `","`, `"},{"`. */
const JSON_SEPARATOR = /^[}\]]*,[[{]*$/u;

/** The closer of the quoted part opened at `opener`, on the same line. */
const partCloser = (text: string, opener: number, lineEnd: number): number => {
  const quote = text.charCodeAt(opener);
  for (let index = opener + 1; index < lineEnd; index += 1) {
    const code = text.charCodeAt(index);
    if (code === quote) return index;
    if (code === BACKSLASH && quote === DOUBLE) index += 1;
  }
  return -1;
};

interface Enclosing {
  /** The quotes a string opened earlier on the line still holds open, not counting `it's`. */
  readonly open: ReadonlySet<number>;
  /** The lines above leave a double quote open, so the next one can close it. */
  readonly doubleAbove: boolean;
}

/** What stands open at a position. Positions must not decrease, so a whole text is walked once. */
const enclosingQuotes = (text: string): ((position: number) => Enclosing) => {
  const open = new Set<number>();
  let doubleAbove = false;
  let index = 0;
  return (position) => {
    for (; index < position; index += 1) {
      const code = text.charCodeAt(index);
      if (isLineBreak(code)) {
        if (open.has(DOUBLE)) doubleAbove = !doubleAbove;
        open.clear();
      } else if (code === BACKSLASH) {
        const run = countBackslashes(text, index);
        index += run % 2 === 1 ? run : run - 1;
      } else if (isQuoteCode(code)) {
        const apostrophe =
          code === SINGLE && isWordCode(text.charCodeAt(index - 1)) && isWordCode(text.charCodeAt(index + 1));
        if (!apostrophe && !open.delete(code)) open.add(code);
      }
    }
    return { open, doubleAbove };
  };
};

/** Where the shell word that starts with the quoted value at `start` ends, or `start` when it is unclear. */
const wordEnd = (text: string, start: number, limit: number, { open, doubleAbove }: Enclosing): number => {
  let lineEnd = start;
  while (lineEnd < limit && !isLineBreak(text.charCodeAt(lineEnd))) lineEnd += 1;
  let cursor = start;
  let closedBy: number | undefined;
  while (cursor < lineEnd) {
    const code = text.charCodeAt(cursor);
    if (code === BACKSLASH) {
      if (text.charCodeAt(cursor + 1) !== SINGLE || open.has(SINGLE)) break;
      closedBy = undefined;
      cursor += 2;
      continue;
    }
    if (!isQuoteCode(code)) {
      let end = cursor;
      while (end < lineEnd && text.charCodeAt(end) !== BACKSLASH && !isQuoteCode(text.charCodeAt(end))) {
        if (endsWord(text.charCodeAt(end)) || text.charCodeAt(end) === EQUALS) break;
        end += 1;
      }
      const after = text.charCodeAt(end);
      if (end === cursor || after === EQUALS || after === COLON) break;
      closedBy = undefined;
      cursor = end;
      continue;
    }
    if (cursor !== start && (open.has(code) || (code === SINGLE && closedBy === SINGLE))) break;
    const closer = partCloser(text, cursor, lineEnd);
    if (closer === -1) {
      const cut = cursor !== start && code === DOUBLE && !doubleAbove;
      if (!cut) break;
      let end = cursor + 1;
      while (end < lineEnd && !endsWord(text.charCodeAt(end))) end += 1;
      const part = text.slice(cursor + 1, end);
      if (part.length > 0 && !part.includes("=")) cursor = end;
      break;
    }
    if (cursor !== start && code === DOUBLE && JSON_SEPARATOR.test(text.slice(cursor + 1, closer))) break;
    const after = text.charCodeAt(closer + 1);
    if (cursor !== start && (after === EQUALS || after === COLON || (code === SINGLE && isWordCode(after))))
      break;
    closedBy = code;
    cursor = closer + 1;
  }
  return cursor;
};

const followsEquals = (text: string, position: number): boolean => {
  let index = position - 1;
  while (index > 0 && isBlank(text.charCodeAt(index))) index -= 1;
  return text.charCodeAt(index) === EQUALS;
};

/** Longer spans for the masked `=` values in `spans` whose word continues past what was masked. */
export const shellWordSpans = (text: string, spans: readonly SecretSpan[]): SecretSpan[] => {
  const enclosingAt = enclosingQuotes(text);
  return spans.flatMap((span, index) => {
    if (span.replacement !== SENTINEL || !isQuoteCode(text.charCodeAt(span.start))) return [];
    if (endsWord(text.charCodeAt(span.end)) || !followsEquals(text, span.start)) return [];
    const limit = spans[index + 1]?.start ?? text.length;
    const end = wordEnd(text, span.start, limit, enclosingAt(span.start));
    return end > span.end ? [{ start: span.start, end, replacement: SENTINEL }] : [];
  });
};
