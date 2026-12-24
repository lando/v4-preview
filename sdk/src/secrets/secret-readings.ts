/**
 * Secret masking over every reading of a text.
 *
 * The scan of the text as written is the floor: it runs unchanged, and other
 * readings only add masked ranges to it, so reading more can never show a byte
 * the plain scan hides. The other reading is each JSON string literal, decoded
 * and read as if it were printed on its own.
 */
import { replacePatternsBounded, replaceSpansBounded, retainWithinBytes } from "./bounded-redaction.ts";
import { encodeInLiteral, jsonLiterals } from "./json-literals.ts";
import { type LineMergeObserver, observeLineMerge } from "./line-merges.ts";
import type { OpenSecretConstruct } from "./secret-constructs.ts";
import { SENTINEL } from "./secret-lexeme.ts";
import { TRIGGER, finalSpans, findOpenSecretConstruct, scanSecretText } from "./secret-scanner.ts";
import { type SecretSpan, mergeSecretSpans, narrowSpan, renderSecretSpans } from "./secret-spans.ts";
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

/** A literal that holds line breaks is a document, so its first line can start a YAML key. */
const readDecoded = (decoded: string, depth: number): readonly SecretSpan[] => {
  const lead = decoded.includes("\n") ? "" : MID_LINE;
  const text = `${lead}${decoded}`;
  const spans = mergeSecretSpans([
    ...finalSpans(text, scanSecretText(text)),
    ...urlUserinfoSpans(text),
    ...literalSpans(text, depth - 1),
  ]);
  return spans.flatMap((span) => {
    const narrowed = narrowSpan(text, span);
    return narrowed === undefined
      ? []
      : [{ ...narrowed, start: narrowed.start - lead.length, end: narrowed.end - lead.length }];
  });
};

/** The ranges of `text` that hold a secret once its JSON string literals are decoded. */
const literalSpans = (text: string, depth = MAX_LITERAL_DEPTH): readonly SecretSpan[] => {
  if (depth === 0 || !text.includes("\\")) return [];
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
}

/** In a prefix, a span that reaches past the open construct would take its opener away. */
const readPass = (staged: string, close: boolean): Pass => {
  const scan = scanSecretText(staged);
  const { open } = scan;
  const added = scan.triggered || ESCAPED_TRIGGER.test(staged) ? literalSpans(staged) : [];
  return {
    staged,
    open,
    floor: close ? finalSpans(staged, scan) : scan.spans,
    added: close || open === undefined ? added : added.filter((span) => span.end <= open.start),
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
  if (first.added.length === 0) return floorOnly();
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
    if (rendered === output || (count === 0 && pass.added.length === 0)) return rendered;
    output = rendered;
  }
  return retainWithinBytes(SENTINEL, maxBytes);
};
