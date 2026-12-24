/**
 * Secret masking over every reading of a text.
 *
 * The scan of the text as written is the floor: it runs unchanged, and other
 * readings only add masked ranges to it, so reading more can never show a byte
 * the plain scan hides. They are each JSON string literal decoded and read as if
 * it were printed on its own, the whole of a shell word, a name without the
 * letter of the escape before it, and a key right after the opener of a message.
 */
import { replacePatternsBounded, replaceSpansBounded, retainWithinBytes } from "./bounded-redaction.ts";
import { encodeInLiteral, jsonLiterals } from "./json-literals.ts";
import { type LineMergeObserver, observeLineMerge } from "./line-merges.ts";
import type { OpenSecretConstruct } from "./secret-constructs.ts";
import { SENTINEL } from "./secret-lexeme.ts";
import {
  type SecretScan,
  TRIGGER,
  finalSpans,
  findOpenSecretConstruct,
  scanSecretText,
} from "./secret-scanner.ts";
import {
  type SecretSpan,
  mergeSecretSpans,
  narrowSpan,
  renderSecretSpans,
  uncoveredSpans,
} from "./secret-spans.ts";
import { shellWordSpans } from "./shell-word-spans.ts";
import { URL_USERINFO_REPLACEMENTS, redactUrlUserinfo, urlUserinfoSpans } from "./url-userinfo.ts";

/** JSON inside JSON is read this many levels deep. */
const MAX_LITERAL_DEPTH = 6;
const MAX_PASSES = 8;

const PLAIN_TRIGGER = new RegExp(TRIGGER.source, "iu");
/** An escape that can spell a trigger: `:\/\/`, `\u0026`, `\u0070assword`. */
const ESCAPED_TRIGGER = /\\(?:\/|u00)/u;
/** Stands before text that does not begin a line. No grammar form accepts it. */
const MID_LINE = "\0";

const maySpellTrigger = (source: string): boolean =>
  PLAIN_TRIGGER.test(source) || ESCAPED_TRIGGER.test(source);

/** The letter of an encoded control character directly before a name: `\\nauth=`. */
const ESCAPE_LETTER = /(?<=\\)[bfnrt](?=[A-Za-z])/gu;
/** A quote directly before `name: ` when the value opens with the other quote. */
const MESSAGE_OPENER = /(["'])(?=[\w.-]+:[ \t]+(?!\1)["'])/gu;

/**
 * Spans found once `pattern`'s single characters no longer count as part of what
 * follows them. The respelled text has the same length, so its spans fit `text`.
 * It says nothing new about a value that `scan` kept, such as a reference.
 */
const respelledSpans = (text: string, scan: SecretScan, pattern: RegExp): readonly SecretSpan[] => {
  const respelled = text.replace(pattern, MID_LINE);
  return respelled === text ? [] : uncoveredSpans(scan.kept, scanSecretText(respelled).spans);
};

/** The value of a quoted message's key, closed on its own line and not itself a key. */
const isMessageValue = (text: string, span: SecretSpan): boolean =>
  /^["'][^\r\n]*$/u.test(text.slice(span.start, span.end)) && !/[:=]/u.test(text.charAt(span.end));

/** Everything the other readings of `text` mask. */
const addedSpans = (text: string, scan: SecretScan, depth: number): readonly SecretSpan[] => {
  const escaped = text.includes("\\");
  const spans: SecretSpan[] = [];
  if (scan.triggered) {
    spans.push(...shellWordSpans(text, scan.spans));
    if (escaped) spans.push(...respelledSpans(text, scan, ESCAPE_LETTER));
    spans.push(...respelledSpans(text, scan, MESSAGE_OPENER).filter((span) => isMessageValue(text, span)));
  }
  if (escaped && (scan.triggered || ESCAPED_TRIGGER.test(text))) spans.push(...literalSpans(text, depth));
  return spans;
};

/** A literal that holds line breaks is a document, so its first line can start a YAML key. */
const readDecoded = (decoded: string, depth: number): readonly SecretSpan[] => {
  const lead = decoded.includes("\n") ? "" : MID_LINE;
  const text = `${lead}${decoded}`;
  const scan = scanSecretText(text);
  const spans = mergeSecretSpans([
    ...finalSpans(text, scan),
    ...urlUserinfoSpans(text),
    ...addedSpans(text, scan, depth - 1),
  ]);
  return spans.flatMap((span) => {
    const narrowed = narrowSpan(text, span);
    return narrowed === undefined
      ? []
      : [{ ...narrowed, start: narrowed.start - lead.length, end: narrowed.end - lead.length }];
  });
};

/** The ranges of `text` that hold a secret once its JSON string literals are decoded. */
const literalSpans = (text: string, depth: number): readonly SecretSpan[] => {
  if (depth === 0) return [];
  return jsonLiterals(text, maySpellTrigger).flatMap(({ decoded, sourceOffset }) =>
    readDecoded(decoded, depth).map((span) => ({
      start: sourceOffset(span.start),
      end: sourceOffset(span.end),
      replacement: encodeInLiteral(span.replacement),
    })),
  );
};

interface Pass {
  readonly staged: string;
  readonly open: OpenSecretConstruct | undefined;
  readonly floor: readonly SecretSpan[];
  readonly added: readonly SecretSpan[];
  /** Masking changed more than the masked bytes, so the output has to be read again. */
  readonly unsettled: boolean;
}

/** A value from an escaped opener to a plain quote took one side of another string's quotes with it. */
const unpairsQuotes = (text: string, span: SecretSpan): boolean =>
  text.charAt(span.start) === "\\" &&
  /["']/u.test(text.charAt(span.end - 1)) &&
  text.charAt(span.end - 2) !== "\\";

/** In a prefix, a span that reaches past the open construct would take its opener away. */
const readPass = (staged: string, close: boolean): Pass => {
  const scan = scanSecretText(staged);
  const { open } = scan;
  const floor = close ? finalSpans(staged, scan) : scan.spans;
  const added = uncoveredSpans(floor, addedSpans(staged, scan, MAX_LITERAL_DEPTH));
  const kept = close || open === undefined ? added : added.filter((span) => span.end <= open.start);
  return {
    staged,
    open,
    floor,
    added: kept,
    unsettled: kept.length > 0 || floor.some((span) => unpairsQuotes(staged, span)),
  };
};

const mergedSpans = (pass: Pass): readonly SecretSpan[] => mergeSecretSpans([...pass.floor, ...pass.added]);

const holdsSameConstruct = (left: string, right: string): boolean => {
  const [before, after] = [findOpenSecretConstruct(left), findOpenSecretConstruct(right)];
  if (before === undefined || after === undefined) return before === after;
  return left.slice(before.start) === right.slice(after.start);
};

/** Mask every secret construct in complete text (`close` true) or in a prefix. */
export const redactSecrets = (text: string, close: boolean, onLineMerge?: LineMergeObserver): string => {
  const first = readPass(redactUrlUserinfo(text), close);
  const observe = (staged: string, spans: readonly SecretSpan[]): void => {
    if (onLineMerge === undefined) return;
    for (const span of [...spans].reverse()) observeLineMerge(staged, span, onLineMerge);
  };
  const floorOnly = (): string => {
    observe(first.staged, first.floor);
    return renderSecretSpans(first.staged, first.floor);
  };
  if (!first.unsettled) return floorOnly();
  // Masking changes which quotes pair up, so the output is read again until it stops changing.
  const passes = [{ staged: first.staged, spans: mergedSpans(first) }];
  let output = renderSecretSpans(first.staged, mergedSpans(first));
  while (true) {
    const next = readPass(redactUrlUserinfo(output), close);
    const spans = mergedSpans(next);
    const rendered = renderSecretSpans(next.staged, spans);
    if (rendered === output) break;
    if (passes.length === MAX_PASSES) return close ? SENTINEL : floorOnly();
    passes.push({ staged: next.staged, spans });
    output = rendered;
  }
  // A stream holds or releases a prefix by its open construct, which added spans must leave alone.
  if (!close && !holdsSameConstruct(renderSecretSpans(first.staged, first.floor), output)) return floorOnly();
  for (const pass of passes) observe(pass.staged, pass.spans);
  return output;
};

/** Bounded complete-text masking: exact, or `undefined` when the budget is exceeded. */
export const redactSecretsBounded = (text: string, maxBytes: number): string | undefined => {
  let output = text;
  for (let count = 0; count <= MAX_PASSES; count += 1) {
    const staged = replacePatternsBounded(output, URL_USERINFO_REPLACEMENTS, maxBytes);
    if (staged === undefined) return undefined;
    const pass = readPass(staged, true);
    const rendered = replaceSpansBounded(staged, mergedSpans(pass), maxBytes);
    if (rendered === undefined) return undefined;
    if (rendered === output || (count === 0 && !pass.unsettled)) return rendered;
    output = rendered;
  }
  return retainWithinBytes(SENTINEL, maxBytes);
};
