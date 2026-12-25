/**
 * Continuation tracking for one released open secret construct.
 *
 * When a stream releases an unresolved value before its closer arrives (a line
 * or byte bound, a truncated line, or a live time bound), the following lines
 * of that stream are still inside it. This module carries the constant-size
 * state needed to recognize the end of the value and what replaces it:
 *
 * - a quoted value keeps its opener quote and escape depth, the backslashes carried across a fragment
 *   boundary, and which suffix rule ends an `=` or signed-query shell word;
 * - a `Bearer` introducer has no value of its own, so its token arrives on a
 *   later line after arbitrary whitespace. The first run of token characters is
 *   the value: a credential is masked, a prose word ends suppression untouched.
 *
 * It is pure and allocation-light: one pass per line, no buffering, so the
 * consumer decides how long to suppress and when the bound ends it.
 */

import { bearerTokenEnd, isBearerWord } from "./secret-bearer.ts";
import type { OpenSecretConstruct } from "./secret-constructs.ts";
import {
  SENTINEL,
  countBackslashes,
  introducerBefore,
  isAssignmentStop,
  isBlank,
  isEncodedInnerQuote,
  isQueryStop,
  isSpaceCode,
  runsIntoSecret,
  singleQuotedEnd,
} from "./secret-lexeme.ts";
import { looksLikeCredential } from "./secret-value-mask.ts";

const BACKSLASH = 92;
const QUOTE_DOUBLE = 34;
const QUOTE_SINGLE = 39;
const QUESTION = 63;
const AMPERSAND = 38;

/** Which suffix rule ends a quoted value after its closing quote. */
export type ContinuationSuffix = "assignment" | "query" | "none";

export interface QuotedContinuation {
  readonly kind: "quoted";
  /** The value's opener quote. */
  readonly quote: string;
  readonly escapeRun: number;
  /** The suffix rule to skip after the closer (`none` for the colon forms). */
  readonly suffix: ContinuationSuffix;
  /** True when a YAML key at the start of its line introduced the value. */
  readonly startsLine: boolean;
  /** Trailing backslashes carried across a contiguous fragment boundary. */
  readonly backslashes: number;
}

/** A released `Bearer` introducer whose token has not arrived or ended yet. */
export interface BearerContinuation {
  readonly kind: "bearer";
  /** True once a credential token began in an earlier fragment without closing yet. */
  readonly inToken?: boolean | undefined;
}

/** A released YAML block scalar (`|` / `>`) whose indented body is still open. */
export interface YamlBlockContinuation {
  readonly kind: "yaml-block";
  readonly keyIndent: number;
  /** Leading blanks accumulated on the current line, or `undefined` once mid-indented-line. */
  readonly lineIndent?: number | undefined;
}

export type SecretContinuation = QuotedContinuation | BearerContinuation | YamlBlockContinuation;

/**
 * Start tracking a released open construct: a quoted value, a YAML block
 * scalar, or a `Bearer` introducer whose token is still to come.
 */
export const startSecretContinuation = (
  text: string,
  construct: OpenSecretConstruct,
  boundary: ContinuationBoundary = "line",
): SecretContinuation | undefined => {
  if (construct.yamlBlockIndent !== undefined)
    return { kind: "yaml-block", keyIndent: construct.yamlBlockIndent, lineIndent: 0 };
  if (construct.quote === undefined)
    return isBearerWord(text.slice(construct.start), 0) ? { kind: "bearer" } : undefined;
  const escapeRun = countBackslashes(text, construct.valueStart);
  const mark = text.charCodeAt(construct.start);
  const suffix: ContinuationSuffix = construct.keepsValueQuoting
    ? "none"
    : mark === QUESTION || mark === AMPERSAND
      ? "query"
      : "assignment";
  let backslashes = 0;
  if (boundary === "fragment")
    while (text.charCodeAt(text.length - 1 - backslashes) === BACKSLASH) backslashes += 1;
  return {
    kind: "quoted",
    quote: construct.quote,
    escapeRun,
    suffix,
    startsLine: construct.startsLine === true,
    backslashes,
  };
};

/**
 * Where the continuation is reading: a real line boundary consumes a trailing
 * backslash (it escapes the newline itself, as the complete-text grammar does),
 * while a contiguous fragment keeps the parity for its next piece.
 */
export type ContinuationBoundary = "line" | "fragment";

export interface SecretContinuationStep {
  readonly state: SecretContinuation;
  /** Index just past the value in this line, or `-1` when it stays open. */
  readonly closedAt: number;
  /** Text that replaced the value before `closedAt` (empty for quoted forms). */
  readonly replacement: string;
  /** True when a `Bearer` value turned out to be prose, so the line is untouched. */
  readonly prose: boolean;
}

const openStep = (state: SecretContinuation): SecretContinuationStep => ({
  state,
  closedAt: -1,
  replacement: "",
  prose: false,
});

const isSpaceOnly = (content: string): boolean => {
  for (let index = 0; index < content.length; index += 1)
    if (!isSpaceCode(content.charCodeAt(index))) return false;
  return true;
};

/** True when text follows the quote at `quoteAt` directly, as it does an opener; a closer mostly ends its word. */
const opensValue = (content: string, quoteAt: number): boolean =>
  quoteAt + 1 < content.length && !isAssignmentStop(content.charCodeAt(quoteAt + 1));

/** Read the token a released `Bearer` introducer introduced on this line or fragment. */
const continueBearer = (
  state: BearerContinuation,
  content: string,
  boundary: ContinuationBoundary,
): SecretContinuationStep => {
  if (state.inToken === true) {
    const tokenEnd = bearerTokenEnd(content, 0);
    if (boundary === "fragment" && tokenEnd === content.length) return openStep(state);
    return { state: { kind: "bearer" }, closedAt: tokenEnd, replacement: SENTINEL, prose: false };
  }
  if (isSpaceOnly(content)) return openStep(state);
  let tokenStart = 0;
  while (tokenStart < content.length && isSpaceCode(content.charCodeAt(tokenStart))) tokenStart += 1;
  const tokenEnd = bearerTokenEnd(content, tokenStart);
  if (tokenEnd === tokenStart) return { state, closedAt: -1, replacement: "", prose: true };
  // A cut fragment ending mid-token cannot yet prove the token is harmless prose
  // (e.g. `"  abcdef"` followed by `"1234567890"`), so fail closed until its delimiter.
  if (boundary === "fragment" && tokenEnd === content.length) {
    return openStep({ kind: "bearer", inToken: true });
  }
  if (!looksLikeCredential(content.slice(tokenStart, tokenEnd)))
    return { state, closedAt: -1, replacement: "", prose: true };
  return { state, closedAt: tokenEnd, replacement: SENTINEL, prose: false };
};

/** Read one line or fragment of a released YAML block scalar: indented or blank lines stay suppressed. */
const continueYamlBlock = (
  state: YamlBlockContinuation,
  content: string,
  boundary: ContinuationBoundary,
): SecretContinuationStep => {
  if (state.lineIndent === undefined) {
    return openStep({ ...state, lineIndent: boundary === "line" ? 0 : undefined });
  }
  let blanks = 0;
  while (blanks < content.length && isBlank(content.charCodeAt(blanks))) blanks += 1;
  const totalIndent = state.lineIndent + blanks;
  if (blanks === content.length) {
    return openStep({ ...state, lineIndent: boundary === "line" ? 0 : totalIndent });
  }
  if (totalIndent > state.keyIndent) {
    return openStep({ ...state, lineIndent: boundary === "line" ? 0 : undefined });
  }
  return { state: { ...state, lineIndent: 0 }, closedAt: 0, replacement: "", prose: false };
};

/**
 * Advance the continuation over one line. A `\r` before the line's terminator
 * belongs to the terminator, not the value. When the value ends, the step
 * reports where it ended and what replaced it, so the consumer can resume
 * scanning the rest of the line.
 */
export const continueSecretValue = (
  state: SecretContinuation,
  line: string,
  boundary: ContinuationBoundary = "line",
): SecretContinuationStep => {
  const content = line.endsWith("\r") ? line.slice(0, -1) : line;
  if (state.kind === "bearer") return continueBearer(state, content, boundary);
  if (state.kind === "yaml-block") return continueYamlBlock(state, content, boundary);
  const quote = state.quote.charCodeAt(0);
  let backslashes = state.backslashes;
  const isStop =
    state.suffix === "none" ? undefined : state.suffix === "query" ? isQueryStop : isAssignmentStop;
  let innerQuote = -1;
  let closer = -1;
  for (let index = 0; index < content.length; index += 1) {
    const code = content.charCodeAt(index);
    if (code === QUOTE_DOUBLE && quote === code && isEncodedInnerQuote(state.escapeRun, backslashes)) {
      if (innerQuote === -1) innerQuote = index;
    } else if (code === quote && (quote !== QUOTE_DOUBLE || state.escapeRun > 0 || backslashes % 2 === 0)) {
      // A value whose closer never came runs on to the opener of the next one, so read that one as well.
      const next = opensValue(content, index) ? introducerBefore(content, index) : undefined;
      if (next !== undefined)
        return { state: { ...state, backslashes: 0 }, closedAt: next, replacement: "", prose: false };
      closer =
        quote === QUOTE_SINGLE && state.escapeRun === 0
          ? (singleQuotedEnd(content, index, isStop, state.startsLine) ?? -1)
          : index + 1;
      if (innerQuote !== -1 && isStop && runsIntoSecret(content, closer, isStop)) closer = innerQuote + 1;
      break;
    }
    backslashes = code === BACKSLASH ? backslashes + 1 : 0;
  }
  if (closer < 0)
    return {
      state: { ...state, backslashes: boundary === "line" ? 0 : backslashes },
      closedAt: -1,
      replacement: "",
      prose: false,
    };
  let end = closer;
  if (isStop) while (end < content.length && !isStop(content.charCodeAt(end))) end += 1;
  return { state: { ...state, backslashes: 0 }, closedAt: end, replacement: "", prose: false };
};
