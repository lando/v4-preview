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

const lineEndAfter = (text: string, from: number): number => {
  const found = text.slice(from).search(/[\r\n]/u);
  return found === -1 ? text.length : from + found;
};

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

/** A string opened earlier on the line, and not by `it's`, ends at the next quote of its kind. */
const openQuotesBefore = (text: string, position: number): ReadonlySet<number> => {
  const open = new Set<number>();
  for (const quote of [DOUBLE, SINGLE]) {
    let count = 0;
    for (let index = text.lastIndexOf("\n", position - 1) + 1; index < position; index += 1) {
      const code = text.charCodeAt(index);
      if (code === BACKSLASH) {
        const run = countBackslashes(text, index);
        index += run % 2 === 1 ? run : run - 1;
      } else if (code === quote) {
        const apostrophe =
          quote === SINGLE &&
          isWordCode(text.charCodeAt(index - 1)) &&
          isWordCode(text.charCodeAt(index + 1));
        if (!apostrophe) count += 1;
      }
    }
    if (count % 2 === 1) open.add(quote);
  }
  return open;
};

/** Where the shell word that starts with the quoted value at `start` ends, or `start` when it is unclear. */
const wordEnd = (text: string, start: number, limit: number): number => {
  const enclosing = openQuotesBefore(text, start);
  const lineEnd = Math.min(limit, lineEndAfter(text, start));
  let cursor = start;
  let closedBy: number | undefined;
  while (cursor < lineEnd) {
    const code = text.charCodeAt(cursor);
    if (code === BACKSLASH) {
      if (text.charCodeAt(cursor + 1) !== SINGLE || enclosing.has(SINGLE)) break;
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
    if (cursor !== start && (enclosing.has(code) || (code === SINGLE && closedBy === SINGLE))) break;
    const closer = partCloser(text, cursor, lineEnd);
    if (closer === -1) {
      if (cursor === start || code === SINGLE) break;
      cursor += 1;
      while (cursor < lineEnd && !endsWord(text.charCodeAt(cursor))) cursor += 1;
      break;
    }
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
export const shellWordSpans = (text: string, spans: readonly SecretSpan[]): SecretSpan[] =>
  spans.flatMap((span, index) => {
    if (span.replacement !== SENTINEL || !isQuoteCode(text.charCodeAt(span.start))) return [];
    if (!followsEquals(text, span.start)) return [];
    const end = wordEnd(text, span.start, spans[index + 1]?.start ?? text.length);
    return end > span.end ? [{ start: span.start, end, replacement: SENTINEL }] : [];
  });
