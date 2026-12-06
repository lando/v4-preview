/**
 * The secret scanner: one pass over text yields every masked span and the
 * leftmost construct the grammar could still complete.
 *
 * Masking and open detection are the same scan, so a construct the grammar
 * masks and the construct the line-stream holds can never disagree. A trigger
 * search finds candidate positions (`password` and its family, `Bearer`, a
 * signed-query separator, a URL scheme, an encoded scheme); from a trigger the
 * scanner recovers the name run, classifies it with the shared recognizers,
 * reads the separator and value once, and advances past everything it examined.
 * Text with no trigger costs one regex test.
 *
 * URL userinfo masks first as a regex stage, then the grammar forms, then
 * `Bearer`, then signed queries; the value-view module owns the two stages that
 * read a composed value. A construct that leaves a value domain keeps the
 * remaining replacement text, which is exactly what repeated whole-string
 * stages produce.
 */
import {
  type BoundedSpan as SecretSpan,
  replacePatternsBounded,
  replaceSpansBounded,
} from "./bounded-redaction.ts";
import { BEARER_LENGTH, isBearerWord, matchBearer } from "./secret-bearer.ts";
import type { OpenSecretConstruct, ScanContext, SecretConstruct } from "./secret-constructs.ts";
import { grammarAt } from "./secret-grammar.ts";
import {
  type EnclosingQuote,
  countBackslashes,
  isNameCode,
  isQuoteCode,
  isWordCode,
  nameRunEnd,
} from "./secret-lexeme.ts";
import { openConstructReplacement } from "./secret-value-mask.ts";
import { signedQuery } from "./secret-value-view.ts";
import { URL_USERINFO_REPLACEMENTS, redactUrlUserinfo } from "./url-userinfo.ts";

const QUOTE_DOUBLE = 34;
const QUOTE_SINGLE = 39;
const BACKSLASH = 92;
const NEWLINE = 10;
const CARRIAGE_RETURN = 13;

interface SecretScan {
  readonly spans: readonly SecretSpan[];
  readonly open: OpenSecretConstruct | undefined;
}

/**
 * Module-scoped non-reentrant scan context reused across `scanSecretText`
 * calls so the hot path allocates zero closures or context objects per line.
 */
let activeText = "";
let quoteCursor = 0;
let quoteOpen: EnclosingQuote | undefined;

const enclosingQuoteAt = (position: number): EnclosingQuote | undefined => {
  const text = activeText;
  let cursor = quoteCursor;
  let open = quoteOpen;
  if (position < cursor) {
    // Out-of-order lookahead (e.g. `matchBearer` falling back to an earlier trigger)
    // resets cleanly to the start of `position`'s line.
    cursor = text.lastIndexOf("\n", position - 1) + 1;
    open = undefined;
  } else if (position > cursor) {
    const lineStart = text.lastIndexOf("\n", position - 1) + 1;
    if (lineStart > cursor) {
      cursor = lineStart;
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
  quoteCursor = cursor;
  quoteOpen = open;
  return open;
};

const SHARED_SCAN_CONTEXT: ScanContext = {
  lastSpanEnd: -1,
  lastSpanCode: -1,
  enclosingQuoteAt,
};

/**
 * Every position that can start a scanner-owned construct. `password` and its
 * family cover the name forms (including `api_key`/`apikey` and the `auth`
 * family); `key` covers structural names such as `private_key`; `[?&]` covers
 * signed queries; the URL scheme and its encoded spelling cover the regex stage.
 */
const TRIGGER =
  /(?:password|passwd|secret|token|credential|bearer|api[_-]?key|auth|signature|sig|key|[?&]|:\/\/|%3a%2f%2f)/giu;

/** Find the construct a trigger position belongs to, if any. */
const constructAtTrigger = (
  text: string,
  index: number,
  trigger: string,
  context: ScanContext,
): SecretConstruct | undefined => {
  if (trigger === "?" || trigger === "&") return signedQuery(text, index, context);
  if (isBearerWord(text, index)) {
    const bearer = matchBearer(text, index, context);
    if (bearer !== undefined) return bearer;
  }
  let runStart = index;
  while (runStart > 0 && runStart > context.lastSpanEnd && isNameCode(text.charCodeAt(runStart - 1)))
    runStart -= 1;
  const runEnd = nameRunEnd(text, index);
  if (runEnd === runStart) return undefined;
  const grammar = grammarAt(text, runStart, runEnd, context);
  if (grammar !== undefined) return grammar;
  // A run may end with a `Bearer` word after `.` or `-` (`foo.Bearer tok`):
  // earlier positions inside the name run are followed by name characters,
  // never whitespace, so only the tail of the run can introduce a Bearer token.
  const bearerAt = runEnd - BEARER_LENGTH;
  if (bearerAt > runStart && isBearerWord(text, bearerAt)) {
    const bearer = matchBearer(text, bearerAt, context);
    if (bearer !== undefined) return bearer;
  }
  return undefined;
};

/**
 * Scan `text` once. `collectSpans` is false for a caller that only needs the
 * open construct, so the trigger walk is the same code either way.
 */
const scanSecretText = (text: string, collectSpans = true): SecretScan => {
  TRIGGER.lastIndex = 0;
  const spans: SecretSpan[] = [];
  let open: OpenSecretConstruct | undefined;
  let cursor = 0;
  let match = TRIGGER.exec(text);
  if (match === null) return { spans, open };
  activeText = text;
  quoteCursor = 0;
  quoteOpen = undefined;
  SHARED_SCAN_CONTEXT.lastSpanEnd = -1;
  SHARED_SCAN_CONTEXT.lastSpanCode = -1;
  const context = SHARED_SCAN_CONTEXT;
  while (match !== null) {
    const index = match.index;
    const trigger = match[0];
    if (index < cursor) {
      match = TRIGGER.exec(text);
      continue;
    }
    const construct = constructAtTrigger(text, index, trigger, context);
    if (construct === undefined) {
      cursor =
        trigger === "?" || trigger === "&" || !isNameCode(text.charCodeAt(index))
          ? index + 1
          : nameRunEnd(text, index);
    } else {
      if (construct.open !== undefined && open === undefined) open = construct.open;
      if (construct.replacement !== undefined) {
        if (construct.replacement.length > 0) {
          context.lastSpanEnd = construct.spanEnd;
          context.lastSpanCode = construct.replacement.charCodeAt(construct.replacement.length - 1);
        }
        if (collectSpans)
          spans.push({
            start: construct.spanStart,
            end: construct.spanEnd,
            replacement: construct.replacement,
          });
      }
      cursor = Math.max(cursor, construct.end);
    }
    if (cursor > index) TRIGGER.lastIndex = cursor;
    match = TRIGGER.exec(text);
  }
  activeText = "";
  return { spans, open };
};

const renderSecretSpans = (text: string, spans: readonly SecretSpan[]): string => {
  if (spans.length === 0) return text;
  const parts: string[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) parts.push(text.slice(cursor, span.start));
    parts.push(span.replacement);
    cursor = span.end;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts.join("");
};

/** Spans plus the closing of an unproven value, in ascending order. */
const finalSpans = (text: string, scan: SecretScan): readonly SecretSpan[] => {
  const open = scan.open;
  if (open === undefined) return scan.spans;
  if (open.maskReplacement !== undefined) {
    const start = open.maskStart ?? open.valueStart;
    const end = open.maskEnd ?? text.length;
    const before = scan.spans.filter((span) => span.end <= start);
    return [...before, { start, end, replacement: open.maskReplacement }];
  }
  if (open.quote === undefined) return scan.spans;
  const before = scan.spans.filter((span) => span.end <= open.valueStart);
  const replacement = openConstructReplacement(text.slice(open.valueStart), open.keepsValueQuoting);
  return [...before, { start: open.valueStart, end: text.length, replacement }];
};

/** Mask every secret construct in complete text (`close` true) or in a prefix. */
export const redactSecrets = (text: string, close: boolean): string => {
  const staged = redactUrlUserinfo(text);
  const scan = scanSecretText(staged);
  return renderSecretSpans(staged, close ? finalSpans(staged, scan) : scan.spans);
};

/** Bounded complete-text masking: exact, or `undefined` when the budget is exceeded. */
export const redactSecretsBounded = (text: string, maxBytes: number): string | undefined => {
  const staged = replacePatternsBounded(text, URL_USERINFO_REPLACEMENTS, maxBytes);
  if (staged === undefined) return undefined;
  const scan = scanSecretText(staged);
  return replaceSpansBounded(staged, finalSpans(staged, scan), maxBytes);
};

/** The leftmost construct the grammar could still complete in already-redacted text. */
export const findOpenSecretConstruct = (text: string): OpenSecretConstruct | undefined =>
  scanSecretText(text, false).open;

/** Mask an unresolved construct in complete text from its value to the end. */
export const maskOpenSecretConstruct = (text: string, construct: OpenSecretConstruct): string => {
  if (construct.maskReplacement !== undefined) {
    const start = construct.maskStart ?? construct.valueStart;
    const end = construct.maskEnd ?? text.length;
    return `${text.slice(0, start)}${construct.maskReplacement}${text.slice(end)}`;
  }
  if (construct.quote === undefined) return text;
  const replacement = openConstructReplacement(text.slice(construct.valueStart), construct.keepsValueQuoting);
  return `${text.slice(0, construct.valueStart)}${replacement}`;
};
