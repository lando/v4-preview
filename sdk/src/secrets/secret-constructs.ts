/**
 * Grammar constructs the secret scanner recognizes.
 *
 * Each matcher takes the name run it is asked about and returns the value span
 * and its masked replacement, or an open construct when a quote opener has no
 * closer yet. The assignment, quoted-key member, and block-mapping key forms
 * share the same name vocabulary as the recognizers in `secret-names.ts`, so a
 * name is classified exactly once and grammar and recognizer cannot disagree.
 *
 * The `=` and signed-query forms replace a quoted value with a bare sentinel;
 * the colon forms keep the value's own quoting (and escaped-JSON backslash run)
 * so a masked document still parses the value as a string. Published defaults,
 * typed YAML/JSON scalars, and complete environment or secret references stay
 * readable.
 */

import { REDACTED } from "./redactor.ts";
import {
  isCodeValue,
  isEmptyLiteral,
  isOperator,
  isQuotedSymbol,
  isTokenCount,
  quotedCallEnd,
} from "./secret-code.ts";
import {
  type ClosedValue,
  type EnclosingQuote,
  type OpenValue,
  SENTINEL,
  countBackslashes,
  isAssignmentStop,
  isBlank,
  isMemberStop,
  isNameCode,
  isQuoteCode,
  isSpaceCode,
  isWordCode,
  readQuoted,
  readQuotedWord,
  readUnquoted,
} from "./secret-lexeme.ts";
import { isSecretFieldName, isSecretStructuralName } from "./secret-names.ts";
import {
  MEMBER_TYPED_LITERAL,
  isEmptyQuotedValue,
  isQuotedOrBarePublishedDefault,
  keepsReference,
  sentinelInQuotesOf,
} from "./secret-value-mask.ts";

const BACKSLASH = 92;
const QUOTE_DOUBLE = 34;
const QUOTE_SINGLE = 39;
const NEWLINE = 10;
const CARRIAGE_RETURN = 13;
const COLON = 58;
const EQUALS = 61;
const DOT_CHAR = 46;
const UNDERSCORE = 95;
const DASH = 45;
const OPEN_BRACKET = 91;
const CLOSE_BRACKET = 93;
const OPEN_BRACE = 123;
const CLOSE_BRACE = 125;
const CLOSE_PAREN = 41;
const COMMA = 44;
const SEMICOLON = 59;
const QUESTION = 63;
const AMPERSAND = 38;

/**
 * Per-scan lexical context passed from `scanSecretText` to construct matchers:
 * - `lastSpanEnd` / `lastSpanCode` supply the effective left-boundary character
 *   after an earlier masked span so single-pass redaction stays idempotent.
 * - `quoteCursor` / `quoteOpen` track the lazy forward quote-state cursor
 *   advanced by {@link enclosingQuoteAt} with zero closure allocations and no
 *   module-global text retention.
 * - `quotedKey` reports a `name: "value"` left alone because a quote opens right
 *   before the name.
 */
export interface ScanContext {
  readonly text: string;
  lastSpanEnd: number;
  lastSpanCode: number;
  quoteCursor: number;
  quoteOpen: EnclosingQuote | undefined;
  quotedKey: boolean;
}

/** Lazily advance the per-scan quote cursor to `position` on its current line. */
export const enclosingQuoteAt = (
  context: ScanContext | undefined,
  position: number,
): EnclosingQuote | undefined => {
  if (context === undefined) return undefined;
  const text = context.text;
  let cursor = context.quoteCursor;
  let open = context.quoteOpen;
  if (position < cursor) {
    // Out-of-order lookahead (e.g. `matchBearer` falling back to an earlier trigger)
    // resets cleanly to the start of `position`'s line.
    cursor = text.lastIndexOf("\n", position - 1) + 1;
    open = undefined;
  } else {
    // Look for the line break only in the text not walked yet, so a long line costs one walk.
    const lineBreak = text.slice(cursor, position).lastIndexOf("\n");
    if (lineBreak !== -1) {
      cursor += lineBreak + 1;
      open = undefined;
    }
  }
  while (cursor < position) {
    const code = text.charCodeAt(cursor);
    if (code === NEWLINE || code === CARRIAGE_RETURN) {
      open = undefined;
      cursor += 1;
      continue;
    }
    if (open === undefined) {
      if (code === BACKSLASH) {
        const run = countBackslashes(text, cursor);
        const next = text.charCodeAt(cursor + run);
        if (isQuoteCode(next)) {
          if (
            next === QUOTE_SINGLE &&
            cursor > 0 &&
            isWordCode(text.charCodeAt(cursor - 1)) &&
            isWordCode(text.charCodeAt(cursor + run + 1))
          ) {
            cursor += run + 1;
            continue;
          }
          open = { quote: next, run };
          cursor += run + 1;
          continue;
        }
        cursor += run;
        continue;
      }
      if (isQuoteCode(code)) {
        if (
          code === QUOTE_SINGLE &&
          cursor > 0 &&
          isWordCode(text.charCodeAt(cursor - 1)) &&
          isWordCode(text.charCodeAt(cursor + 1))
        ) {
          cursor += 1;
          continue;
        }
        open = { quote: code, run: 0 };
        cursor += 1;
        continue;
      }
      cursor += 1;
      continue;
    }
    if (open.run === 0) {
      if (open.quote === QUOTE_DOUBLE && code === BACKSLASH) {
        cursor += 2;
        continue;
      }
      if (code === open.quote) open = undefined;
      cursor += 1;
      continue;
    }
    if (code === BACKSLASH) {
      const run = countBackslashes(text, cursor);
      if (run === open.run && text.charCodeAt(cursor + run) === open.quote) {
        open = undefined;
        cursor += run + 1;
        continue;
      }
      cursor += run;
      continue;
    }
    cursor += 1;
  }
  context.quoteCursor = cursor;
  context.quoteOpen = open;
  return open;
};

const isCloserFollowCode = (code: number): boolean =>
  Number.isNaN(code) ||
  isSpaceCode(code) ||
  code === COMMA ||
  code === CLOSE_BRACE ||
  code === CLOSE_BRACKET ||
  code === CLOSE_PAREN ||
  code === SEMICOLON ||
  code === COLON;

/**
 * True when the value at `valueStart` is text encoded inside the string that
 * opens right before its name (`"password=\"x\""`): both quotes are double and
 * the value's is escaped more deeply, so it can't close that string.
 */
export const isEncodedInside = (text: string, nameStart: number, valueStart: number): boolean => {
  if (text.charCodeAt(nameStart - 1) !== QUOTE_DOUBLE) return false;
  const run = countBackslashes(text, valueStart);
  if (run % 2 === 0 || text.charCodeAt(valueStart + run) !== QUOTE_DOUBLE) return false;
  let before = 0;
  while (before < run && text.charCodeAt(nameStart - 2 - before) === BACKSLASH) before += 1;
  return before < run;
};

/**
 * True when the quote at `valueStart` closes an enclosing string that was
 * already open before the construct, rather than opening a quoted secret value.
 */
export const closesEnclosingQuote = (
  text: string,
  valueStart: number,
  quoted: ClosedValue | OpenValue,
  enclosing: EnclosingQuote | undefined,
): boolean => {
  if (enclosing === undefined) return false;
  const run = countBackslashes(text, valueStart);
  const quoteAt = valueStart + run;
  const quote = text.charCodeAt(quoteAt);
  if (quote !== enclosing.quote || run !== enclosing.run) return false;
  if ("open" in quoted) return quoted.holdsQuote !== true;
  if (!isCloserFollowCode(text.charCodeAt(quoteAt + 1))) return false;
  // Inspect the quoted span itself (before any shell-word suffix `readQuotedWord`
  // appended, e.g. `","` before `password` in `{"cmd":"export TOKEN=","password":...}`).
  const inner = readQuoted(text, valueStart, enclosing);
  if (inner === undefined || "open" in inner) return true;
  const innerCloseAt = inner.end - 1 - run;
  let allDelimiters = true;
  for (let index = quoteAt + 1; index < innerCloseAt; index += 1) {
    if (!isCloserFollowCode(text.charCodeAt(index))) {
      allDelimiters = false;
      break;
    }
  }
  if (allDelimiters) return true;
  let after = quoted.end;
  if (text.charCodeAt(after) === quote) after += 1;
  while (isBlank(text.charCodeAt(after))) after += 1;
  return text.charCodeAt(after) === COLON;
};

/** Effective character code before `position`, accounting for an adjacent masked span. */
export const effectivePreviousCode = (text: string, position: number, context?: ScanContext): number => {
  if (position === 0) return -1;
  if (context !== undefined && position === context.lastSpanEnd) return context.lastSpanCode;
  return text.charCodeAt(position - 1);
};

/** A construct that the secret grammar could still complete if more text arrived. */
export interface OpenSecretConstruct {
  /** Index where the construct begins: its name, query prefix, or `Bearer`. */
  readonly start: number;
  /** Index where its value begins; everything from here on is unproven. */
  readonly valueStart: number;
  /** The value's opener quote, or `undefined` for a `Bearer` introducer or YAML block scalar. */
  readonly quote: string | undefined;
  /** True when masking keeps the value's own quoting (the colon forms). */
  readonly keepsValueQuoting: boolean;
  /** True when a YAML key at the start of its line introduced the quoted value. */
  readonly startsLine?: boolean;
  /** Key column indentation when this construct is an open YAML block scalar (`|`, `>`). */
  readonly yamlBlockIndent?: number;
  /** Optional span override when closing masks a different range than `valueStart..end`. */
  readonly maskStart?: number;
  readonly maskEnd?: number;
  readonly maskReplacement?: string;
}

/** The construct in another form of its text, where the character at `index` stands at `moved(index)`. */
export const moveOpenConstruct = (
  open: OpenSecretConstruct,
  moved: (index: number) => number,
): OpenSecretConstruct => ({
  ...open,
  start: moved(open.start),
  valueStart: moved(open.valueStart),
  ...(open.maskStart === undefined ? {} : { maskStart: moved(open.maskStart) }),
  ...(open.maskEnd === undefined ? {} : { maskEnd: moved(open.maskEnd) }),
});

/**
 * One recognized construct. `replacement` is `undefined` when the construct is
 * kept as written; `spanStart`..`spanEnd` is the value range it would replace.
 */
export interface SecretConstruct {
  readonly start: number;
  readonly end: number;
  readonly spanStart: number;
  readonly spanEnd: number;
  readonly replacement: string | undefined;
  readonly open?: OpenSecretConstruct;
}

/**
 * A structural name must end with its sensitive segment: a trailing separator
 * (`api_key_`) has an empty last segment, which the generated name grammar
 * never accepted, so the recognizer and the grammar stay in agreement.
 */
export const isStructuralRun = (name: string): boolean => {
  const last = name.charCodeAt(name.length - 1);
  return last !== DOT_CHAR && last !== UNDERSCORE && last !== DASH && isSecretStructuralName(name);
};

export const maskedSpan = (
  start: number,
  spanStart: number,
  spanEnd: number,
  replacement: string,
): SecretConstruct => ({ start, end: spanEnd, spanStart, spanEnd, replacement });

export const keptSpan = (start: number, end: number): SecretConstruct => ({
  start,
  end,
  spanStart: end,
  spanEnd: end,
  replacement: undefined,
});

/** The construct's text as it appears after its own replacement is applied. */
export const renderConstruct = (text: string, construct: SecretConstruct): string =>
  construct.replacement === undefined
    ? text.slice(construct.start, construct.end)
    : `${text.slice(construct.start, construct.spanStart)}${construct.replacement}${text.slice(construct.spanEnd, construct.end)}`;

/** An open quoted value: its opener has no closer yet. */
export const openQuotedConstruct = (
  text: string,
  start: number,
  valueStart: number,
  keepsValueQuoting: boolean,
  startsLine = false,
): SecretConstruct => ({
  start,
  // An open value is unproven, but complete constructs inside it are still
  // masked on the prefix path; complete text masks from the value onward.
  end: valueStart,
  spanStart: valueStart,
  spanEnd: valueStart,
  replacement: undefined,
  open: {
    start,
    valueStart,
    quote: text.charAt(valueStart + countBackslashes(text, valueStart)),
    keepsValueQuoting,
    ...(startsLine ? { startsLine } : {}),
  },
});

/** A `Bearer` introducer with no value: it has no quote and appends nothing. */
export const openIntroducer = (start: number, valueStart: number): SecretConstruct => ({
  start,
  end: valueStart,
  spanStart: valueStart,
  spanEnd: valueStart,
  replacement: undefined,
  open: { start, valueStart, quote: undefined, keepsValueQuoting: false },
});

/**
 * The `=` assignment and the colon-plus-quoted-value form. The `=` name is
 * broad (`isSecretFieldName`); the colon name is structural, because a false
 * positive there would swallow a diagnostic or a capability flag.
 */
export const matchAssignment = (
  text: string,
  runStart: number,
  runEnd: number,
  name: string,
  context?: ScanContext,
): SecretConstruct | undefined => {
  const previous = effectivePreviousCode(text, runStart, context);
  if (previous === QUESTION || previous === AMPERSAND || isNameCode(previous)) return undefined;
  let separator = runEnd;
  while (isBlank(text.charCodeAt(separator))) separator += 1;
  const separatorCode = text.charCodeAt(separator);
  if (separatorCode === EQUALS && isSecretFieldName(name)) {
    if (isOperator(text, separator)) return undefined;
    let valueStart = separator + 1;
    while (isBlank(text.charCodeAt(valueStart))) valueStart += 1;
    const valueQuoteAt = valueStart + countBackslashes(text, valueStart);
    const hasQuoteStart = isQuoteCode(text.charCodeAt(valueQuoteAt));
    const enclosing = hasQuoteStart ? enclosingQuoteAt(context, runStart) : undefined;
    const quoted = hasQuoteStart ? readQuotedWord(text, valueStart, isAssignmentStop, enclosing) : undefined;
    if (quoted !== undefined) {
      if (closesEnclosingQuote(text, valueStart, quoted, enclosing)) return undefined;
      if ("open" in quoted) {
        // `"token="` closes a shell string opened before the name; never hold it.
        if (
          previous === text.charCodeAt(valueQuoteAt) &&
          !quoted.holdsQuote &&
          !isEncodedInside(text, runStart, valueStart)
        )
          return undefined;
        return openQuotedConstruct(text, runStart, valueStart, false);
      }
      const raw = text.slice(valueStart, quoted.end);
      if (
        isEmptyQuotedValue(raw) ||
        isQuotedOrBarePublishedDefault(raw) ||
        isQuotedSymbol(raw, text.charCodeAt(quoted.end)) ||
        isTokenCount(name, raw) ||
        keepsReference(raw, text.charCodeAt(quoted.end), isAssignmentStop)
      )
        return keptSpan(runStart, quoted.end);
      return maskedSpan(runStart, valueStart, quoted.end, REDACTED);
    }
    const value = readUnquoted(text, valueStart, isAssignmentStop, enclosing);
    if (value === undefined) return undefined;
    const raw = text.slice(valueStart, value.end);
    if (
      isQuotedOrBarePublishedDefault(raw) ||
      isEmptyLiteral(raw) ||
      isTokenCount(name, raw) ||
      keepsReference(raw, text.charCodeAt(value.end), isAssignmentStop)
    )
      return keptSpan(runStart, value.end);
    const isSpaced = separator > runEnd && valueStart > separator + 1;
    if (isSpaced && isCodeValue(text, valueStart, value.end)) return undefined;
    // A quote opened before the name could close inside the call.
    const call =
      isSpaced && !enclosingQuoteAt(context, runStart) ? quotedCallEnd(text, valueStart) : undefined;
    const rest = call === undefined ? undefined : readUnquoted(text, call, isAssignmentStop);
    return maskedSpan(runStart, valueStart, rest?.end ?? call ?? value.end, REDACTED);
  }
  if (separatorCode !== COLON || !isStructuralRun(name)) return undefined;
  let valueStart = separator + 1;
  let blanks = 0;
  while (isBlank(text.charCodeAt(valueStart))) {
    valueStart += 1;
    blanks += 1;
  }
  if (blanks === 0) return undefined;
  const valueQuoteAt = valueStart + countBackslashes(text, valueStart);
  const quote = text.charCodeAt(valueQuoteAt);
  if (!isQuoteCode(quote)) return undefined;
  const openerRun = valueQuoteAt - valueStart;
  if (isQuoteCode(previous) && !isEncodedInside(text, runStart, valueStart)) {
    if (context !== undefined) context.quotedKey = true;
    return undefined;
  }
  const enclosing = enclosingQuoteAt(context, runStart);
  const value = readQuoted(text, valueStart, enclosing);
  if (value === undefined) return undefined;
  if (closesEnclosingQuote(text, valueStart, value, enclosing)) return undefined;
  if ("open" in value) return openQuotedConstruct(text, runStart, valueStart, true);
  const raw = text.slice(valueStart, value.end);
  const terminator = text.charCodeAt(value.end);
  const terminatorRun = countBackslashes(text, value.end);
  // Encoding writes `\n` once per level, so its backslashes number half the closing quote's escape.
  const escapedSpace =
    quote === QUOTE_DOUBLE &&
    terminatorRun * 2 === openerRun + 1 &&
    text.charCodeAt(value.end - 2) === BACKSLASH &&
    /[nrt]/u.test(text.charAt(value.end + terminatorRun));
  if (
    isEmptyQuotedValue(raw) ||
    isQuotedOrBarePublishedDefault(raw) ||
    isQuotedSymbol(raw, terminator) ||
    keepsReference(raw, escapedSpace ? NEWLINE : terminator, isAssignmentStop)
  )
    return keptSpan(runStart, value.end);
  return maskedSpan(runStart, valueStart, value.end, sentinelInQuotesOf(raw, "", ""));
};

/** A quoted key in JSON, Python, or escaped-JSON spelling, then its scalar member. */
export const matchMember = (
  text: string,
  runStart: number,
  runEnd: number,
  name: string,
  context?: ScanContext,
): SecretConstruct | undefined => {
  // The structural checks come first: most triggers in prose have no key
  // opener, and the name recognizer is the expensive part.
  const keyQuoteAt = runStart - 1;
  const keyQuote = text.charCodeAt(keyQuoteAt);
  if (!isQuoteCode(keyQuote)) return undefined;
  let runAt = keyQuoteAt;
  while (runAt > 0 && text.charCodeAt(runAt - 1) === BACKSLASH) runAt -= 1;
  const previous = effectivePreviousCode(text, runAt, context);
  if (isNameCode(previous)) return undefined;
  const keyRun = text.slice(runAt, keyQuoteAt);
  for (let offset = 0; offset < keyRun.length; offset += 1)
    if (text.charCodeAt(runEnd + offset) !== BACKSLASH) return undefined;
  if (text.charCodeAt(runEnd + keyRun.length) !== keyQuote) return undefined;
  let separator = runEnd + keyRun.length + 1;
  while (isBlank(text.charCodeAt(separator))) separator += 1;
  if (text.charCodeAt(separator) !== COLON || !isSecretFieldName(name)) return undefined;
  let valueStart = separator + 1;
  while (isBlank(text.charCodeAt(valueStart))) valueStart += 1;
  // Never a nested object or array value; an existing sentinel is an opaque value.
  const valueCode = text.charCodeAt(valueStart);
  if (valueCode === OPEN_BRACE) return undefined;
  if (valueCode === OPEN_BRACKET && !text.startsWith(SENTINEL, valueStart)) return undefined;
  const quoted = readQuoted(text, valueStart);
  let value: ClosedValue | undefined;
  if (quoted === undefined) {
    value = readUnquoted(text, valueStart, isMemberStop);
  } else if ("open" in quoted) {
    return openQuotedConstruct(text, runAt, valueStart, true);
  } else {
    value = quoted;
  }
  if (value === undefined) return undefined;
  const raw = text.slice(valueStart, value.end);
  if (
    MEMBER_TYPED_LITERAL.test(raw) ||
    isEmptyQuotedValue(raw) ||
    isQuotedOrBarePublishedDefault(raw) ||
    isQuotedSymbol(raw, text.charCodeAt(value.end)) ||
    isTokenCount(name, raw) ||
    keepsReference(raw, text.charCodeAt(value.end), isMemberStop)
  )
    return keptSpan(runStart, value.end);
  return maskedSpan(
    runStart,
    valueStart,
    value.end,
    sentinelInQuotesOf(raw, keyRun, String.fromCharCode(keyQuote)),
  );
};
