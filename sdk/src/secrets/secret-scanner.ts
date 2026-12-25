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
 * `secret-readings.ts` masks URL userinfo first as a regex stage, then runs this
 * scan, which applies the grammar forms, then
 * `Bearer`, then signed queries; the value-view module owns the two stages that
 * read a composed value. A construct that leaves a value domain keeps the
 * remaining replacement text, which is exactly what repeated whole-string
 * stages produce.
 */
import { type LineMergeObserver, observeLineMerge } from "./line-merges.ts";
import { BEARER_LENGTH, isBearerWord, matchBearer } from "./secret-bearer.ts";
import type { OpenSecretConstruct, ScanContext, SecretConstruct } from "./secret-constructs.ts";
import { grammarAt } from "./secret-grammar.ts";
import { isNameCode, nameRunEnd } from "./secret-lexeme.ts";
import type { SecretSpan, TextRange } from "./secret-spans.ts";
import { openConstructReplacement } from "./secret-value-mask.ts";
import { signedQuery } from "./secret-value-view.ts";

export interface SecretScan {
  readonly spans: readonly SecretSpan[];
  readonly open: OpenSecretConstruct | undefined;
  /** Secret-named values shown on purpose: a reference, a published default, an empty value. */
  readonly kept: readonly TextRange[];
  /** A quote right before a `name: "value"` kept it from being read as a construct. */
  readonly quotedKey: boolean;
  /** The text holds a trigger, whether or not it starts a construct. */
  readonly triggered: boolean;
}

/**
 * Every position that can start a scanner-owned construct. `password` and its
 * family cover the name forms (including `api_key`/`apikey` and the `auth`
 * family); `key` covers structural names such as `private_key`; `[?&]` covers
 * signed queries; the URL scheme and its encoded spelling cover the regex stage.
 */
export const TRIGGER =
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
export const scanSecretText = (text: string, collectSpans = true): SecretScan => {
  TRIGGER.lastIndex = 0;
  const spans: SecretSpan[] = [];
  let open: OpenSecretConstruct | undefined;
  const kept: TextRange[] = [];
  let cursor = 0;
  let match = TRIGGER.exec(text);
  if (match === null) return { spans, open, kept, quotedKey: false, triggered: false };
  const context: ScanContext = {
    text,
    lastSpanEnd: -1,
    lastSpanCode: -1,
    quoteCursor: 0,
    quoteOpen: undefined,
    quotedKey: false,
  };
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
      } else if (construct.open === undefined) kept.push({ start: construct.start, end: construct.end });
      cursor = Math.max(cursor, construct.end);
    }
    if (cursor > index) TRIGGER.lastIndex = cursor;
    match = TRIGGER.exec(text);
  }
  return { spans, open, kept, quotedKey: context.quotedKey, triggered: true };
};

/** Spans plus the closing of an unproven value, in ascending order. */
export const finalSpans = (text: string, scan: SecretScan): readonly SecretSpan[] => {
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

/** The leftmost construct the grammar could still complete in already-redacted text. */
export const findOpenSecretConstruct = (text: string): OpenSecretConstruct | undefined =>
  scanSecretText(text, false).open;

/** Mask an unresolved construct in complete text from its value to the end. */
export const maskOpenSecretConstruct = (
  text: string,
  construct: OpenSecretConstruct,
  onLineMerge?: LineMergeObserver,
): string => {
  if (construct.maskReplacement !== undefined) {
    const start = construct.maskStart ?? construct.valueStart;
    const end = construct.maskEnd ?? text.length;
    if (onLineMerge !== undefined)
      observeLineMerge(text, { start, end, replacement: construct.maskReplacement }, onLineMerge);
    return `${text.slice(0, start)}${construct.maskReplacement}${text.slice(end)}`;
  }
  if (construct.quote === undefined) return text;
  const replacement = openConstructReplacement(text.slice(construct.valueStart), construct.keepsValueQuoting);
  if (onLineMerge !== undefined)
    observeLineMerge(text, { start: construct.valueStart, end: text.length, replacement }, onLineMerge);
  return `${text.slice(0, construct.valueStart)}${replacement}`;
};
