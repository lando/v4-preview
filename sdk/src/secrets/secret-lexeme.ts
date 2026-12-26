/**
 * Character-level readers for the secret scanner.
 *
 * The scanner replaces the regex secret grammars, so every value shape the
 * grammars accepted lives here as an explicit reader: a quoted value in each
 * accepted quoting (plain double quote with backslash escapes, an escaped
 * opener read as its decoded text, single quote with doubled quotes), a quoted shell word with
 * its non-stop suffix, an unquoted value with complete environment/secret
 * reference forms and `[redacted]` sentinels as opaque units, and a YAML plain
 * scalar. Each reader returns the end offset it consumed and says whether a
 * quote opener was left unterminated, which is the only open state the scanner
 * reports.
 *
 * Every reader advances forward over each character at most once, so a scan is
 * linear by construction and an adversarial run cannot backtrack.
 */

import { REDACTED as SENTINEL } from "./redactor.ts";
import { isSignedQueryName } from "./secret-names.ts";

export { SENTINEL };

const QUOTE_DOUBLE = 34;
const QUOTE_SINGLE = 39;
const BACKSLASH = 92;
const DOLLAR = 36;
const OPEN_BRACE = 123;
const CLOSE_BRACE = 125;
const CLOSE_BRACKET = 93;
const AMPERSAND = 38;
const COMMA = 44;
const SEMICOLON = 59;
const CLOSE_PAREN = 41;
const BACKTICK = 96;
const COLON = 58;
const EQUALS = 61;
const SPACE = 32;
const TAB = 9;

/** `[A-Za-z0-9_.-]`, the characters a secret name run may contain. */
export const isNameCode = (code: number): boolean =>
  (code >= 48 && code <= 57) ||
  (code >= 65 && code <= 90) ||
  (code >= 97 && code <= 122) ||
  code === 95 ||
  code === 46 ||
  code === 45;

export const nameRunEnd = (text: string, at: number): number => {
  let end = at;
  while (end < text.length && isNameCode(text.charCodeAt(end))) end += 1;
  return end;
};

export const isBlank = (code: number): boolean => code === SPACE || code === TAB;

/** `[A-Za-z0-9_]`, the word characters `\b` uses. */
export const isWordCode = (code: number): boolean =>
  (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;

/** The ECMAScript `\s` set, spelled out so a reader never compiles a regex per character. */
export const isSpaceCode = (code: number): boolean =>
  code === SPACE ||
  (code >= 9 && code <= 13) ||
  code === 0xa0 ||
  code === 0x1680 ||
  (code >= 0x2000 && code <= 0x200a) ||
  code === 0x2028 ||
  code === 0x2029 ||
  code === 0x202f ||
  code === 0x205f ||
  code === 0x3000 ||
  code === 0xfeff;

/** A stop class: the characters a value of one grammar may not contain. */
export type StopCode = (code: number) => boolean;

/** `]`, whitespace, `,`, `;`, `"`, `'`, `}` — the `=` assignment stop class. */
export const isAssignmentStop: StopCode = (code) =>
  isSpaceCode(code) ||
  code === CLOSE_BRACKET ||
  code === COMMA ||
  code === SEMICOLON ||
  code === QUOTE_DOUBLE ||
  code === QUOTE_SINGLE ||
  code === CLOSE_BRACE;

/** `]`, `&`, whitespace, `"`, `'`, `}` — the signed-query stop class. */
export const isQueryStop: StopCode = (code) =>
  isSpaceCode(code) ||
  code === CLOSE_BRACKET ||
  code === AMPERSAND ||
  code === QUOTE_DOUBLE ||
  code === QUOTE_SINGLE ||
  code === CLOSE_BRACE;

/** `]`, whitespace, `,`, `;`, `}`, `"`, `'`, `)`, backtick — the quoted-key member stop class. */
export const isMemberStop: StopCode = (code) =>
  isSpaceCode(code) ||
  code === CLOSE_BRACKET ||
  code === COMMA ||
  code === SEMICOLON ||
  code === CLOSE_BRACE ||
  code === QUOTE_DOUBLE ||
  code === QUOTE_SINGLE ||
  code === CLOSE_PAREN ||
  code === BACKTICK;

export interface ClosedValue {
  /** Offset just past the closing quote. */
  readonly end: number;
}

/** An enclosing string quote already open before the current construct. */
export interface EnclosingQuote {
  readonly quote: number;
  readonly run: number;
}

/** A quoted value whose closer never arrives. */
export interface OpenValue {
  readonly open: true;
  /** A more deeply escaped quote sits in the value, so its opener can't be another string's closer. */
  readonly holdsQuote?: true;
}

/** A quoted value read: closed, open, or not a quote. */
type QuoteRead = ClosedValue | OpenValue | undefined;

export const isQuoteCode = (code: number): boolean => code === QUOTE_DOUBLE || code === QUOTE_SINGLE;

/**
 * True when a quote belongs to an encoded value instead of closing it. Each
 * encoding turns `n` backslashes before a quote into `2n + 1`, so one backslash
 * of the value itself costs `openerRun + 1` here. An odd count of those escapes
 * the quote; an even count is a value that ends in backslashes.
 */
export const isEncodedInnerQuote = (openerRun: number, run: number): boolean =>
  openerRun % 2 === 1 && (run - openerRun) % (2 * (openerRun + 1)) === openerRun + 1;

/** True when `at` starts an even backslash run right before `"` inside a plain `"` string. */
const isEvenBackslashCloser = (
  text: string,
  at: number,
  backslashes: number,
  quote: number,
  enclosingQuote?: EnclosingQuote,
): boolean =>
  enclosingQuote !== undefined &&
  enclosingQuote.quote === QUOTE_DOUBLE &&
  enclosingQuote.run === 0 &&
  quote === QUOTE_DOUBLE &&
  backslashes > 0 &&
  backslashes % 2 === 0 &&
  text.charCodeAt(at + backslashes) === QUOTE_DOUBLE;

const isKeySeparator = (code: number): boolean => code === EQUALS || code === COLON;

/** `=` or `:` right before a quote, so that quote opens another value. */
const opensAnotherValue = (text: string, quoteAt: number): boolean => {
  let before = quoteAt - 1;
  while (text.charCodeAt(before) === BACKSLASH) before -= 1;
  while (isBlank(text.charCodeAt(before))) before -= 1;
  return isKeySeparator(text.charCodeAt(before));
};

/** Where the secret name starts whose `KEY=` or `key: ` stands right before the quote at `quoteAt`. */
export const introducerBefore = (text: string, quoteAt: number): number | undefined => {
  let end = quoteAt;
  while (text.charCodeAt(end - 1) === BACKSLASH) end -= 1;
  while (isBlank(text.charCodeAt(end - 1))) end -= 1;
  if (!isKeySeparator(text.charCodeAt(end - 1))) return undefined;
  end -= 1;
  while (isBlank(text.charCodeAt(end - 1))) end -= 1;
  let start = end;
  while (start > 0 && isNameCode(text.charCodeAt(start - 1))) start -= 1;
  return isSignedQueryName(text.slice(start, end)) ? start : undefined;
};

/**
 * True when the rest of a shell word from `at` ends in another secret's `KEY=`,
 * `key:`, or `Bearer`, as in encoded text where a line break is only `\n`. The
 * word would hide that introducer and leave its secret readable, so a value may
 * not reach past its first closing candidate to such a word.
 */
export const runsIntoSecret = (text: string, at: number, isStop: StopCode): boolean => {
  const end = plainValueEnd(text, at, isStop);
  let last = end;
  // In `KEY=\\\"x`, deeper encoding leaves part of the next opener's escape on the word.
  while (last > at && text.charCodeAt(last - 1) === BACKSLASH) last -= 1;
  if (last === at) return false;
  const isGlued = isKeySeparator(text.charCodeAt(last - 1));
  let separator = isGlued ? last - 1 : end;
  while (isBlank(text.charCodeAt(separator))) separator += 1;
  if (!isKeySeparator(text.charCodeAt(separator)))
    return text.slice(Math.max(at, last - 6), last).toLowerCase() === "bearer";
  const nameEnd = isGlued ? separator : last;
  let nameStart = nameEnd;
  while (nameStart > at && isNameCode(text.charCodeAt(nameStart - 1))) nameStart -= 1;
  return isSignedQueryName(text.slice(nameStart, nameEnd));
};

/**
 * End of a plain single-quoted value whose first closing candidate is `first`.
 * `''` is either an apostrophe in the value or its closer beside the closer of
 * the message around it (`'password='x'' failed`), and the text alone cannot
 * always tell. So `''` extends the value only when it then closes on the same
 * line without reaching another value; otherwise the candidate closes it.
 * Nothing on the line is around the value of a YAML key that starts it, so there
 * the value may close on a later line, or not yet (`undefined`).
 */
export const singleQuotedEnd = (
  text: string,
  first: number,
  isStop?: StopCode,
  startsLine = false,
): number | undefined => {
  let closer = first;
  while (text.charCodeAt(closer + 1) === QUOTE_SINGLE) {
    let next = closer + 2;
    for (; text.charCodeAt(next) !== QUOTE_SINGLE; next += 1) {
      const code = text.charCodeAt(next);
      if (Number.isNaN(code) && startsLine) return undefined;
      if (Number.isNaN(code) || (code === 10 && !startsLine)) return closer + 1;
      if (code === QUOTE_DOUBLE && opensAnotherValue(text, next)) return closer + 1;
    }
    const after = text.charCodeAt(next + 1);
    // `in '/etc/app'` opens other text: a blank before the quote and none after it.
    const opensText = isBlank(text.charCodeAt(next - 1)) && !Number.isNaN(after) && !isMemberStop(after);
    if (opensText || isWordCode(after) || opensAnotherValue(text, next)) return closer + 1;
    closer = next;
  }
  return closer > first && isStop && runsIntoSecret(text, closer + 1, isStop) ? first + 1 : closer + 1;
};

/**
 * Read one quoted value at `at`, allowing a backslash run as an escaped opener.
 * Plain double quotes honor backslash escapes; plain single quotes honor doubled
 * quotes. Encoded double quotes skip deeper escapes. Inside a
 * plain double-quoted string, an escaped opener (`\"`) stops before an
 * unescaped closing `"` so the enclosing JSON string stays parseable. `isStop`
 * is the suffix rule when the value is part of a shell word, and `startsLine`
 * says that a YAML key at the start of its line introduced the value.
 */
export const readQuoted = (
  text: string,
  at: number,
  enclosingQuote?: EnclosingQuote,
  isStop?: StopCode,
  startsLine = false,
): QuoteRead => {
  const backslashes = countBackslashes(text, at);
  const quoteAt = at + backslashes;
  const quote = text.charCodeAt(quoteAt);
  if (!isQuoteCode(quote)) return undefined;
  if (isEvenBackslashCloser(text, at, backslashes, quote, enclosingQuote)) return undefined;
  const contentStart = quoteAt + 1;
  if (quote === QUOTE_DOUBLE && quoteAt === at) {
    for (let index = contentStart; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      if (code === BACKSLASH) {
        index += 1;
        continue;
      }
      if (code === QUOTE_DOUBLE) return { end: index + 1 };
    }
    return { open: true };
  }
  if (quote === QUOTE_SINGLE && backslashes === 0) {
    const first = text.indexOf("'", contentStart);
    if (first === -1) return { open: true };
    // An earlier pass already masked this value, so nothing after it belongs to it.
    const masked = first - contentStart === SENTINEL.length && text.startsWith(SENTINEL, contentStart);
    const end = masked ? first + 1 : singleQuotedEnd(text, first, isStop, startsLine);
    return end === undefined ? { open: true } : { end };
  }
  if (quote === QUOTE_DOUBLE && backslashes % 2 === 1) {
    let innerQuote = -1;
    for (let index = contentStart; index < text.length; index += 1) {
      if (text.charCodeAt(index) !== QUOTE_DOUBLE) continue;
      let preceding = 0;
      while (index - preceding > contentStart && text.charCodeAt(index - 1 - preceding) === BACKSLASH)
        preceding += 1;
      if (isEncodedInnerQuote(backslashes, preceding)) {
        if (innerQuote === -1) innerQuote = index;
        continue;
      }
      // An escaped quote (`\"`) closes the embedded value; an unescaped `"`
      // closes the enclosing string, so stop before it to preserve JSON syntax.
      const enclosingClose =
        preceding % 2 === 0 && enclosingQuote?.quote === QUOTE_DOUBLE && enclosingQuote.run === 0;
      const end = enclosingClose ? index : index + 1;
      return { end: innerQuote !== -1 && isStop && runsIntoSecret(text, end, isStop) ? innerQuote + 1 : end };
    }
    return innerQuote === -1 ? { open: true } : { open: true, holdsQuote: true };
  }
  const closer = text.indexOf(quote === QUOTE_DOUBLE ? '"' : "'", contentStart);
  return closer === -1 ? { open: true } : { end: closer + 1 };
};

const referenceBodyEnd = (text: string, from: number): number => {
  for (let index = from; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === CLOSE_BRACE) return index;
    if (code === 13 || code === 10) return -1;
  }
  return -1;
};

/**
 * If an unquoted value stopped right before `"` with an odd run of trailing
 * backslashes, back up by one so the `\"` escape stays intact in JSON log text.
 */
export const trimEscapedQuoteBackslash = (text: string, start: number, end: number): number => {
  if (end <= start || text.charCodeAt(end) !== QUOTE_DOUBLE) return end;
  let slashes = 0;
  while (end - slashes > start && text.charCodeAt(end - 1 - slashes) === BACKSLASH) slashes += 1;
  return slashes % 2 === 1 ? end - 1 : end;
};

export const plainValueEnd = (text: string, at: number, isStop: StopCode): number => {
  let end = at;
  while (end < text.length) {
    if (!isStop(text.charCodeAt(end))) {
      end += 1;
      continue;
    }
    // A complete sentinel is one opaque value character: the grammar never ends
    // a value inside it, so a masked value stays whole.
    if (text.charCodeAt(end) === CLOSE_BRACKET && text.startsWith(SENTINEL, end - (SENTINEL.length - 1))) {
      end += 1;
      continue;
    }
    break;
  }
  return trimEscapedQuoteBackslash(text, at, end);
};

/**
 * Read a quoted shell word: the quoted value plus every character the grammar
 * does not stop on (`password="x"suffix` is one word). An unterminated opener
 * propagates as open.
 */
export const readQuotedWord = (
  text: string,
  at: number,
  isStop: StopCode,
  enclosingQuote?: EnclosingQuote,
): QuoteRead => {
  const quoted = readQuoted(text, at, enclosingQuote, isStop);
  if (quoted === undefined || "open" in quoted) return quoted;
  // A masked value inside the suffix is one opaque unit, exactly as in the
  // unquoted reader, so `password="a"left[redacted]right` stays one shell word.
  return { end: plainValueEnd(text, quoted.end, isStop) };
};

/**
 * Read one unquoted value at `at`. A quote opener (with or without a backslash
 * run) is never an unquoted value, so an unterminated quoted value is reported
 * by the quoted reader instead of being partly masked. The environment and
 * secret reference forms are consumed with their whole body and trailing
 * non-stop characters so a closing brace is never stranded outside the match.
 */
export const readUnquoted = (
  text: string,
  at: number,
  isStop: StopCode,
  enclosingQuote?: EnclosingQuote,
): ClosedValue | undefined => {
  const backslashes = countBackslashes(text, at);
  const referenceAt = at + backslashes;
  const code = text.charCodeAt(referenceAt);
  if (isQuoteCode(code) && !isEvenBackslashCloser(text, at, backslashes, code, enclosingQuote))
    return undefined;
  if (code === DOLLAR) {
    const doubled = text.charCodeAt(referenceAt + 1) === DOLLAR;
    const braceAt = doubled ? referenceAt + 2 : referenceAt + 1;
    if (text.charCodeAt(braceAt) === OPEN_BRACE) {
      const bodyEnd = referenceBodyEnd(text, braceAt + 1);
      if (bodyEnd !== -1) {
        let end = bodyEnd + 1;
        while (end < text.length && !isStop(text.charCodeAt(end))) end += 1;
        return { end: trimEscapedQuoteBackslash(text, at, end) };
      }
      if (!doubled) {
        let end = braceAt + 1;
        while (end < text.length && !isStop(text.charCodeAt(end))) end += 1;
        return { end: trimEscapedQuoteBackslash(text, at, end) };
      }
    }
  }
  const end = plainValueEnd(text, at, isStop);
  return end > at ? { end } : undefined;
};

/**
 * Read a YAML plain scalar: the rest of the line with trailing blanks removed.
 * It cannot start with a blank or a (possibly escaped) quote opener, because
 * the separator's blank run already belongs to the key.
 */
export const readYamlScalar = (text: string, at: number): ClosedValue | undefined => {
  const first = text.charCodeAt(at);
  if (Number.isNaN(first) || first === SPACE || first === TAB) return undefined;
  const quoteAt = at + countBackslashes(text, at);
  if (isQuoteCode(text.charCodeAt(quoteAt))) return undefined;
  let end = at;
  while (end < text.length) {
    const code = text.charCodeAt(end);
    if (code === 13 || code === 10) break;
    end += 1;
  }
  while (end > at) {
    const code = text.charCodeAt(end - 1);
    if (code !== SPACE && code !== TAB) break;
    end -= 1;
  }
  return end > at ? { end } : undefined;
};

/** Count the backslashes at `at`; a value opener keeps its whole run. */
export const countBackslashes = (text: string, at: number): number => {
  let end = at;
  while (text.charCodeAt(end) === BACKSLASH) end += 1;
  return end - at;
};
