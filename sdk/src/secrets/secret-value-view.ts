/**
 * The signed-query reader and the composed value it (and `Bearer`) reads.
 *
 * Stage order is preserved by reading the value in the view the earlier stages
 * produced: grammar forms first, then `Bearer`, then a signed query. When a
 * value ends inside a composed replacement (a space from a masked assignment, a
 * quote from a masked member), the remaining replacement survives as the
 * query's tail, which is exactly what repeated whole-string stages produce.
 */

import { REDACTED } from "./redactor.ts";
import { isBearerWord, matchBearer } from "./secret-bearer.ts";
import {
  type OpenSecretConstruct,
  type ScanContext,
  type SecretConstruct,
  closesEnclosingQuote,
  enclosingQuoteAt,
  isEncodedInside,
  keptSpan,
  maskedSpan,
  openQuotedConstruct,
  renderConstruct,
} from "./secret-constructs.ts";
import { grammarAt } from "./secret-grammar.ts";
import {
  SENTINEL,
  countBackslashes,
  isNameCode,
  isQueryStop,
  isQuoteCode,
  isWordCode,
  plainValueEnd,
  readQuotedWord,
  readUnquoted,
} from "./secret-lexeme.ts";
import { isSignedQueryName } from "./secret-names.ts";
import { isEmptyQuotedValue, keepsReference } from "./secret-value-mask.ts";

const QUOTE_DOUBLE = 34;
const BACKSLASH = 92;
const DOLLAR = 36;
const OPEN_BRACE = 123;
const QUESTION = 63;
const AMPERSAND = 38;
const DASH = 45;
const EQUALS = 61;

/** The name characters a signed query allows before its `=`. */
const isQueryNameCode = (code: number): boolean => isWordCode(code) || code === DASH;

/** End of a `?name=` / `&name=` parameter name, at the `=`, or `undefined`. */
const readQueryName = (text: string, at: number): number | undefined => {
  const marker = text.charCodeAt(at);
  if (marker !== QUESTION && marker !== AMPERSAND) return undefined;
  let end = at + 1;
  while (end < text.length && isQueryNameCode(text.charCodeAt(end))) end += 1;
  if (end === at + 1 || text.charCodeAt(end) !== EQUALS) return undefined;
  return end;
};

interface ComposedValue {
  readonly end: number;
  readonly text: string;
  readonly leftover: string;
  readonly open?: OpenSecretConstruct;
}

const isReferenceStart = (text: string, at: number): boolean => {
  const position = at + countBackslashes(text, at);
  if (text.charCodeAt(position) !== DOLLAR) return false;
  const braceAt = text.charCodeAt(position + 1) === DOLLAR ? position + 2 : position + 1;
  return text.charCodeAt(braceAt) === OPEN_BRACE;
};

/**
 * Read an unquoted value in the view after the grammar and `Bearer` stages.
 * Constructs that start inside the value are rendered first; when one's
 * replacement leaves the value domain (a space from a masked assignment, a
 * quote from a masked member), the value ends there and the rest of that
 * replacement survives as `leftover`.
 */
const composeValue = (
  text: string,
  from: number,
  isStop: (code: number) => boolean,
  context?: ScanContext,
): ComposedValue => {
  let composed = "";
  let position = from;
  while (position < text.length) {
    const runStart = position === from || !isNameCode(text.charCodeAt(position - 1));
    const piece = runStart
      ? isBearerWord(text, position)
        ? matchBearer(text, position, context)
        : grammarAt(text, position, undefined, context)
      : undefined;
    if (piece !== undefined) {
      if (piece.open !== undefined) {
        return { end: piece.open.valueStart, text: composed, leftover: "", open: piece.open };
      }
      composed += renderConstruct(text, piece);
      position = piece.end;
      const visible = plainValueEnd(composed, 0, isStop);
      if (visible < composed.length)
        return { end: position, text: composed.slice(0, visible), leftover: composed.slice(visible) };
      continue;
    }
    if (text.startsWith(SENTINEL, position)) {
      composed += SENTINEL;
      position += SENTINEL.length;
      continue;
    }
    if (composed.length === 0 && isReferenceStart(text, position)) {
      const reference = readUnquoted(text, position, isStop);
      if (reference !== undefined) {
        composed += text.slice(position, reference.end);
        position = reference.end;
        continue;
      }
    }
    const code = text.charCodeAt(position);
    if (isStop(code)) {
      if (code === QUOTE_DOUBLE && composed.length > 0 && composed.endsWith("\\")) {
        let slashes = 0;
        while (slashes < composed.length && composed.charCodeAt(composed.length - 1 - slashes) === BACKSLASH)
          slashes += 1;
        if (slashes % 2 === 1) {
          composed = composed.slice(0, -1);
          position -= 1;
        }
      }
      break;
    }
    composed += text.charAt(position);
    position += 1;
  }
  return { end: position, text: composed, leftover: "" };
};

/**
 * A signed-query parameter: `?name=value`, where the name is classified with the
 * broad field recognizer plus the signature words, so every query key follows
 * the same vocabulary as the other secret-name surfaces.
 */
export const signedQuery = (text: string, at: number, context?: ScanContext): SecretConstruct | undefined => {
  const nameEnd = readQueryName(text, at);
  if (nameEnd === undefined || !isSignedQueryName(text.slice(at + 1, nameEnd))) return undefined;
  const valueStart = nameEnd + 1;
  const valueQuoteAt = valueStart + countBackslashes(text, valueStart);
  const hasQuoteStart = isQuoteCode(text.charCodeAt(valueQuoteAt));
  const enclosing = hasQuoteStart ? enclosingQuoteAt(context, at) : undefined;
  const quoted = hasQuoteStart ? readQuotedWord(text, valueStart, isQueryStop, enclosing) : undefined;
  if (quoted !== undefined) {
    if (closesEnclosingQuote(text, valueStart, quoted, enclosing)) return undefined;
    if ("open" in quoted) {
      const quote = text.charAt(valueQuoteAt);
      if (
        at > 0 &&
        text.charAt(at - 1) === quote &&
        !quoted.holdsQuote &&
        !isEncodedInside(text, at, valueStart)
      )
        return undefined;
      return openQuotedConstruct(text, at, valueStart, false);
    }
    const value = text.slice(valueStart, quoted.end);
    if (isEmptyQuotedValue(value) || keepsReference(value, text.charCodeAt(quoted.end), isQueryStop))
      return keptSpan(at, quoted.end);
    return maskedSpan(at, valueStart, quoted.end, REDACTED);
  }
  const composed = composeValue(text, valueStart, isQueryStop, context);
  if (composed.open !== undefined) {
    const { maskEnd: _ignoredMaskEnd, ...baseOpen } = composed.open;
    return {
      start: at,
      end: baseOpen.valueStart,
      spanStart: baseOpen.valueStart,
      spanEnd: baseOpen.valueStart,
      replacement: undefined,
      open: {
        ...baseOpen,
        start: at,
        maskStart: valueStart,
        maskReplacement: REDACTED,
      },
    };
  }
  if (composed.text.length === 0) return undefined;
  if (composed.leftover === "" && keepsReference(composed.text, text.charCodeAt(composed.end), isQueryStop))
    return keptSpan(at, composed.end);
  return maskedSpan(at, valueStart, composed.end, `${REDACTED}${composed.leftover}`);
};
