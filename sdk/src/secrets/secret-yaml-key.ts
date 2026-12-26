/**
 * The block-mapping key form (`db_password: value`).
 *
 * A block-mapping key has no blank between the name and its colon, and its bare
 * value is the rest of the line because a YAML plain scalar may contain spaces.
 * The key's search carries the line prefix (indentation and an optional `- `
 * list marker), so an open value reports the line start.
 */
import { REDACTED } from "./redactor.ts";
import { isDeclaration, isQuotedSymbol, isTokenCount } from "./secret-code.ts";
import type { SecretConstruct } from "./secret-constructs.ts";
import { isStructuralRun, keptSpan, maskedSpan, openQuotedConstruct } from "./secret-constructs.ts";
import { type ClosedValue, isAssignmentStop, isBlank, readQuoted, readYamlScalar } from "./secret-lexeme.ts";
import {
  YAML_TYPED_LITERAL,
  isEmptyQuotedValue,
  isQuotedOrBarePublishedDefault,
  keepsReference,
  sentinelInQuotesOf,
} from "./secret-value-mask.ts";

const COLON = 58;
const NEWLINE = 10;
const CARRIAGE_RETURN = 13;
const DASH = 45;
const PLUS = 43;
const PIPE = 124;
const GREATER = 62;
const HASH = 35;

/** The start of a block-mapping key's line prefix (indentation and optional `- `). */
export const yamlPrefixStart = (text: string, runStart: number): number | undefined => {
  let start = runStart;
  while (start > 0 && isBlank(text.charCodeAt(start - 1))) start -= 1;
  if (start > 0 && text.charCodeAt(start - 1) === DASH) {
    if (start === runStart) return undefined;
    start -= 1;
    while (start > 0 && isBlank(text.charCodeAt(start - 1))) start -= 1;
  }
  if (start === 0) return start;
  const previous = text.charCodeAt(start - 1);
  return previous === NEWLINE || previous === CARRIAGE_RETURN ? start : undefined;
};

const isLineEnd = (code: number): boolean =>
  Number.isNaN(code) || code === NEWLINE || code === CARRIAGE_RETURN;

const advanceLineBreak = (text: string, at: number): number => {
  if (at >= text.length) return at;
  if (text.charCodeAt(at) === CARRIAGE_RETURN) return text.charCodeAt(at + 1) === NEWLINE ? at + 2 : at + 1;
  return text.charCodeAt(at) === NEWLINE ? at + 1 : at;
};

/**
 * Parse a YAML 1.2 block scalar header (`|` or `>`, optional chomping `-`/`+`
 * and indentation `1`–`9` in either order, plus optional trailing whitespace or
 * `# comment`) and mask every following indented block line while keeping the
 * indicator intact so the redacted document remains valid YAML.
 */
const matchYamlBlockScalar = (
  text: string,
  prefixStart: number,
  runStart: number,
  valueStart: number,
): SecretConstruct | undefined => {
  const indicator = text.charCodeAt(valueStart);
  if (indicator !== PIPE && indicator !== GREATER) return undefined;
  let cursor = valueStart + 1;
  let explicitIndent = 0;
  const firstMod = text.charCodeAt(cursor);
  if (firstMod === DASH || firstMod === PLUS) {
    cursor += 1;
    const secondMod = text.charCodeAt(cursor);
    if (secondMod >= 49 && secondMod <= 57) {
      explicitIndent = secondMod - 48;
      cursor += 1;
    }
  } else if (firstMod >= 49 && firstMod <= 57) {
    explicitIndent = firstMod - 48;
    cursor += 1;
    const secondMod = text.charCodeAt(cursor);
    if (secondMod === DASH || secondMod === PLUS) cursor += 1;
  }
  // Anything after the indicator and modifiers must be EOL/EOF or blanks + optional `# comment`.
  if (!isLineEnd(text.charCodeAt(cursor))) {
    let trailingBlanks = 0;
    while (isBlank(text.charCodeAt(cursor))) {
      cursor += 1;
      trailingBlanks += 1;
    }
    if (trailingBlanks === 0) return undefined;
    const afterBlanks = text.charCodeAt(cursor);
    if (afterBlanks === HASH) {
      while (!isLineEnd(text.charCodeAt(cursor))) cursor += 1;
    } else if (!isLineEnd(afterBlanks)) {
      return undefined;
    }
  }
  const headerLineEnd = cursor;
  const keyIndent = runStart - prefixStart;
  const contentStart = advanceLineBreak(text, headerLineEnd);
  if (contentStart === headerLineEnd || contentStart >= text.length) {
    return {
      start: prefixStart,
      end: text.length,
      spanStart: text.length,
      spanEnd: text.length,
      replacement: undefined,
      open: {
        start: prefixStart,
        valueStart: text.length,
        quote: undefined,
        keepsValueQuoting: false,
        yamlBlockIndent: keyIndent,
      },
    };
  }
  let lineStart = contentStart;
  let firstContentIndent: string | undefined;
  let lastContentEnd = -1;
  let closed = false;
  while (lineStart < text.length) {
    let lineEnd = lineStart;
    while (lineEnd < text.length) {
      const code = text.charCodeAt(lineEnd);
      if (code === NEWLINE || code === CARRIAGE_RETURN) break;
      lineEnd += 1;
    }
    let blankEnd = lineStart;
    while (blankEnd < lineEnd && isBlank(text.charCodeAt(blankEnd))) blankEnd += 1;
    if (blankEnd < lineEnd) {
      const indent = blankEnd - lineStart;
      if (indent <= keyIndent) {
        closed = true;
        break;
      }
      firstContentIndent ??= text.slice(lineStart, blankEnd);
      lastContentEnd = lineEnd;
    }
    const nextLineStart = advanceLineBreak(text, lineEnd);
    if (nextLineStart === lineEnd) break;
    lineStart = nextLineStart;
  }
  const minIndent = explicitIndent > 0 ? keyIndent + explicitIndent : 0;
  const replacementIndent =
    firstContentIndent === undefined
      ? ""
      : firstContentIndent.length >= minIndent
        ? firstContentIndent
        : " ".repeat(minIndent);
  if (closed) {
    if (lastContentEnd === -1) return keptSpan(prefixStart, headerLineEnd);
    return maskedSpan(prefixStart, contentStart, lastContentEnd, `${replacementIndent}${REDACTED}`);
  }
  return {
    start: prefixStart,
    end: text.length,
    spanStart: text.length,
    spanEnd: text.length,
    replacement: undefined,
    open: {
      start: prefixStart,
      valueStart: contentStart,
      quote: undefined,
      keepsValueQuoting: false,
      yamlBlockIndent: keyIndent,
      ...(lastContentEnd === -1
        ? {}
        : {
            maskStart: contentStart,
            maskEnd: lastContentEnd,
            maskReplacement: `${replacementIndent}${REDACTED}`,
          }),
    },
  };
};

/**
 * A block-mapping key at the start of a line. A bare YAML value is the rest of
 * the line, because a plain scalar may contain spaces; a block scalar (`|`, `>`)
 * masks every indented line below the indicator.
 */
export const matchYaml = (
  text: string,
  runStart: number,
  runEnd: number,
  name: string,
  prefixStart: number,
): SecretConstruct | undefined => {
  // A block-mapping key has no blank between the name and its colon; check that
  // before the recognizer so prose triggers cost one character compare.
  const separator = runEnd;
  if (text.charCodeAt(separator) !== COLON || !isStructuralRun(name)) return undefined;
  let valueStart = separator + 1;
  let blanks = 0;
  while (isBlank(text.charCodeAt(valueStart))) {
    valueStart += 1;
    blanks += 1;
  }
  if (blanks === 0) return undefined;
  const block = matchYamlBlockScalar(text, prefixStart, runStart, valueStart);
  if (block !== undefined) return block;
  const quoted = readQuoted(text, valueStart, undefined, undefined, true);
  let value: ClosedValue | undefined;
  if (quoted === undefined) {
    value = readYamlScalar(text, valueStart);
  } else if ("open" in quoted) {
    return openQuotedConstruct(text, prefixStart, valueStart, true, true);
  } else {
    value = quoted;
  }
  if (value === undefined) return undefined;
  const raw = text.slice(valueStart, value.end);
  if (
    YAML_TYPED_LITERAL.test(raw) ||
    isEmptyQuotedValue(raw) ||
    isQuotedOrBarePublishedDefault(raw) ||
    isDeclaration(raw) ||
    isQuotedSymbol(raw, text.charCodeAt(value.end)) ||
    isTokenCount(name, raw) ||
    keepsReference(raw, text.charCodeAt(value.end), isAssignmentStop)
  )
    return keptSpan(prefixStart, value.end);
  return maskedSpan(prefixStart, valueStart, value.end, sentinelInQuotesOf(raw, "", ""));
};
