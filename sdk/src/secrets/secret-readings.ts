/**
 * Secret masking over every reading of a text.
 *
 * The scan of the text as written is the floor: it runs unchanged, and other
 * readings only add masked ranges to it, so reading more can never show a byte
 * the plain scan hides. They are each JSON string literal decoded and read as if
 * it were printed on its own, the text without its terminal sequences, the whole
 * of a shell word, a name without the letter of the escape before it, and a key
 * right after the opener of a message.
 */
import { replacePatternsBounded, replaceSpansBounded, retainWithinBytes } from "./bounded-redaction.ts";
import {
  CREDENTIAL_TOKEN_REPLACEMENT,
  credentialTokenSpans,
  redactCredentialTokens,
} from "./credential-tokens.ts";
import { type JsonLiteral, encodeInLiteral, jsonLiterals } from "./json-literals.ts";
import { type LineMergeObserver, observeLineMerge } from "./line-merges.ts";
import { type OpenSecretConstruct, moveOpenConstruct } from "./secret-constructs.ts";
import { SENTINEL, isAssignmentStop } from "./secret-lexeme.ts";
import {
  type SecretScan,
  TRIGGER,
  finalSpans,
  findOpenSecretConstruct,
  scanSecretText,
} from "./secret-scanner.ts";
import {
  type SecretSpan,
  type TextRange,
  mergeSecretSpans,
  narrowSpan,
  renderSecretSpans,
  uncoveredSpans,
} from "./secret-spans.ts";
import { keepsReference } from "./secret-value-mask.ts";
import { shellWordSpans } from "./shell-word-spans.ts";
import { INTRODUCERS, readTerminalText } from "./terminal-text.ts";
import { URL_USERINFO_REPLACEMENTS, redactUrlUserinfo, urlUserinfoSpans } from "./url-userinfo.ts";

/** The two classes a pattern alone recognizes. They run before the scan, which reads their masks as opaque values. */
const STAGED_REPLACEMENTS = [...URL_USERINFO_REPLACEMENTS, CREDENTIAL_TOKEN_REPLACEMENT];
const redactStaged = (text: string): string => redactCredentialTokens(redactUrlUserinfo(text));

/** JSON inside JSON, and terminal text inside either, is read this many levels deep. */
const MAX_LITERAL_DEPTH = 6;
const MAX_PASSES = 8;

const PLAIN_TRIGGER = new RegExp(TRIGGER.source, "iu");
/** An escape that can spell a trigger: `:\/\/`, `\u0026`, `\u0070assword`. */
const ESCAPED_TRIGGER = /\\(?:\/|u00)/u;
/** Stands before text that does not begin a line. No grammar form accepts it. */
const MID_LINE = "\0";

const maySpellTrigger = (source: string): boolean =>
  PLAIN_TRIGGER.test(source) || ESCAPED_TRIGGER.test(source);

/** An encoded blank, whose letter runs into the name after it: `\\nauth=`. */
const ENCODED_BLANK = /(?<!\\)\\+[nrt]/gu;
const BLANK_BEFORE_NAME = new RegExp(String.raw`\\[nrt](?=[\w.-]*${TRIGGER.source})`, "giu");
/** A quote directly before `name: ` when the value opens with the other quote. */
const MESSAGE_OPENER = /(["'])(?=[\w.-]+:[ \t]+(?!\1)["'])/gu;

/**
 * Spans found once each `pattern` match reads as `unit`s instead. The respelled
 * text has the same length, so its spans fit `text`. It says nothing new about a
 * value that `scan` kept, such as a reference.
 */
const respelledSpans = (
  text: string,
  scan: SecretScan,
  pattern: RegExp,
  unit: string,
): readonly SecretSpan[] => {
  const respelled = text.replace(pattern, (match) => unit.repeat(match.length));
  return respelled === text ? [] : uncoveredSpans(scan.kept, scanSecretText(respelled).spans);
};

/** The value of a quoted message's key: closed on its own line, not itself a key, and no reference. */
const isMessageValue = (text: string, span: SecretSpan): boolean => {
  const value = text.slice(span.start, span.end);
  return (
    /^["'][^\r\n]*$/u.test(value) &&
    !/[:=]/u.test(text.charAt(span.end)) &&
    !keepsReference(value, Number.NaN, isAssignmentStop)
  );
};

/** True when a match lies outside every one of the ordered `ranges`. */
const outsideOf = (ranges: readonly TextRange[], matches: Iterable<RegExpExecArray>): boolean => {
  let index = 0;
  for (const match of matches) {
    while ((ranges[index]?.end ?? Number.POSITIVE_INFINITY) <= match.index) index += 1;
    if ((ranges[index]?.start ?? Number.POSITIVE_INFINITY) > match.index) return true;
  }
  return false;
};

/** Everything the other readings of `text` mask. */
const addedSpans = (text: string, scan: SecretScan, depth: number): readonly SecretSpan[] => {
  const shown = depth > 0 ? terminalSpans(text, depth) : [];
  const escaped = text.includes("\\");
  if (!escaped && !scan.triggered) return shown;
  const literals =
    depth > 0 && escaped && (scan.triggered || ESCAPED_TRIGGER.test(text))
      ? jsonLiterals(text, maySpellTrigger)
      : [];
  const spans = [...shown, ...literals.flatMap((literal) => literalSpans(literal, depth))];
  if (!scan.triggered) return spans;
  spans.push(...shellWordSpans(text, scan.spans));
  if (scan.quotedKey)
    spans.push(
      ...respelledSpans(text, scan, MESSAGE_OPENER, MID_LINE).filter((span) => isMessageValue(text, span)),
    );
  // Inside a literal the decoded text says where each value ends, so this is for text cut off from its quotes.
  if (escaped && outsideOf(literals, text.matchAll(BLANK_BEFORE_NAME)))
    spans.push(...uncoveredSpans(literals, respelledSpans(text, scan, ENCODED_BLANK, " ")));
  return spans;
};

/** Every span of a decoded text, which `lead` stands before. */
const readDecoded = (decoded: string, depth: number, lead: string): readonly SecretSpan[] => {
  const text = `${lead}${decoded}`;
  const scan = scanSecretText(text);
  const spans = mergeSecretSpans([
    ...finalSpans(text, scan),
    ...urlUserinfoSpans(text),
    ...credentialTokenSpans(text),
    ...addedSpans(text, scan, depth - 1),
  ]);
  return spans.flatMap((span) => {
    const narrowed = narrowSpan(text, span);
    return narrowed === undefined
      ? []
      : [{ ...narrowed, start: narrowed.start - lead.length, end: narrowed.end - lead.length }];
  });
};

/** The ranges that hold a secret once the terminal sequences are gone, in the text that holds them. */
const terminalSpans = (text: string, depth: number): SecretSpan[] => {
  const terminal = readTerminalText(text);
  if (terminal === undefined) return [];
  const { shown, sourceOffset } = terminal;
  return readDecoded(shown, depth, "").map(({ start, end, replacement }) => ({
    start: sourceOffset(start),
    // From the last character, so a color code after the secret stays.
    end: end > start ? sourceOffset(end - 1) + 1 : sourceOffset(start),
    replacement,
  }));
};

/** The leftmost construct later text could complete, as written or as a terminal shows it. */
const openConstruct = (
  text: string,
  open: OpenSecretConstruct | undefined,
): OpenSecretConstruct | undefined => {
  const terminal = readTerminalText(text);
  const hidden = terminal === undefined ? undefined : findOpenSecretConstruct(terminal.shown);
  if (terminal === undefined || hidden === undefined) return open;
  const shown = moveOpenConstruct(hidden, terminal.sourceOffset);
  return open !== undefined && open.start <= shown.start ? open : shown;
};

/**
 * The ranges that hold a secret once `literal` is decoded, in the text around it. A literal that holds line
 * breaks is a document, so its first line can start a YAML key.
 */
const literalSpans = ({ decoded, sourceOffset }: JsonLiteral, depth: number): SecretSpan[] =>
  readDecoded(decoded, depth, decoded.includes("\n") ? "" : MID_LINE).map((span) => ({
    start: sourceOffset(span.start),
    end: sourceOffset(span.end),
    replacement: encodeInLiteral(span.replacement),
  }));

interface Pass {
  readonly staged: string;
  readonly spans: readonly SecretSpan[];
  /** Masking changed more than the masked bytes, so the output has to be read again. */
  readonly unsettled: boolean;
}

/**
 * Bare text or one plain quoted string: swapping one for the other leaves the quotes around it paired as before.
 * It holds no terminal introducer either, because a mask that ends inside a color code leaves the rest as text.
 */
const READS_ALONE = new RegExp(`^(["']?)[^"'\\\\\\r\\n${INTRODUCERS}]*\\1$`, "u");

/** True when the text around a mask may read differently after it. */
const changesReading = (text: string, span: SecretSpan): boolean => {
  const narrowed = narrowSpan(text, span);
  return (
    narrowed !== undefined &&
    !(READS_ALONE.test(text.slice(narrowed.start, narrowed.end)) && READS_ALONE.test(narrowed.replacement))
  );
};

const readPass = (staged: string, scan: SecretScan, floor: readonly SecretSpan[], limit: number): Pass => {
  const added = uncoveredSpans(floor, addedSpans(staged, scan, MAX_LITERAL_DEPTH));
  const kept = limit === staged.length ? added : added.filter((span) => span.end <= limit);
  return {
    staged,
    spans: kept.length === 0 ? floor : mergeSecretSpans([...floor, ...kept]),
    unsettled: kept.length > 0 || floor.some((span) => changesReading(staged, span)),
  };
};

const readComplete = (text: string): Pass => {
  const staged = redactStaged(text);
  const scan = scanSecretText(staged);
  return readPass(staged, scan, finalSpans(staged, scan), staged.length);
};

/** Read the output again until it stops changing, or `undefined` when it does not. */
const settle = (
  first: Pass,
  read: (output: string) => Pass,
): { readonly output: string; readonly passes: readonly Pass[] } | undefined => {
  const passes = [first];
  let output = renderSecretSpans(first.staged, first.spans);
  while (first.unsettled) {
    const next = read(output);
    const rendered = renderSecretSpans(next.staged, next.spans);
    if (rendered === output) break;
    if (passes.length === MAX_PASSES) return undefined;
    passes.push(next);
    output = rendered;
  }
  return { output, passes };
};

/** Mask every secret construct in complete text. */
export const redactSecrets = (text: string): string =>
  settle(readComplete(text), readComplete)?.output ?? SENTINEL;

/** The settled masking of a text that goes on. */
export interface RedactedPrefix {
  readonly text: string;
  /**
   * The leftmost construct later text could complete, at its place in `text`. Take it from here: masks
   * before it change which quotes pair up, so reading `text` again can miss it.
   */
  readonly open: OpenSecretConstruct | undefined;
}

/**
 * Mask every secret construct in a prefix. Its open construct is held as written, so no pass touches the
 * text from there on, and only the text before it settles.
 */
export const redactSecretsPrefix = (text: string, onLineMerge?: LineMergeObserver): RedactedPrefix => {
  const staged = redactStaged(text);
  const scan = scanSecretText(staged);
  const open = openConstruct(staged, scan.open);
  const openStart = open === undefined ? staged.length : Math.min(open.start, open.maskStart ?? open.start);
  // As written, a color code can hide that the value goes on, so nothing in it is masked yet.
  const floor = open === scan.open ? scan.spans : scan.spans.filter((span) => span.start < openStart);
  const held = floor.every((span) => span.end <= openStart) ? staged.length - openStart : 0;
  const readAgain = (output: string): Pass => {
    const settledEnd = output.length - held;
    const next = `${redactStaged(output.slice(0, settledEnd))}${output.slice(settledEnd)}`;
    const nextScan = scanSecretText(next);
    const limit = held > 0 ? next.length - held : (openConstruct(next, nextScan.open)?.start ?? next.length);
    const spans = held > 0 ? nextScan.spans.filter((span) => span.end <= limit) : nextScan.spans;
    return readPass(next, nextScan, spans, limit);
  };
  const settled = settle(readPass(staged, scan, floor, openStart), readAgain);
  if (onLineMerge !== undefined)
    for (const pass of settled?.passes ?? [{ staged, spans: floor }])
      for (const span of [...pass.spans].reverse()) observeLineMerge(pass.staged, span, onLineMerge);
  const output = settled?.output ?? renderSecretSpans(staged, floor);
  const result = {
    text: output,
    open: output === staged ? open : openConstruct(output, findOpenSecretConstruct(output)),
  };
  if (open === undefined || held === 0) return result;
  const moved = moveOpenConstruct(open, (index) => index + result.text.length - held - openStart);
  return result.open !== undefined && result.open.start < moved.start ? result : { ...result, open: moved };
};

/** Bounded complete-text masking: exact, or `undefined` when the budget is exceeded. */
export const redactSecretsBounded = (text: string, maxBytes: number): string | undefined => {
  let output = text;
  for (let count = 0; count <= MAX_PASSES; count += 1) {
    const staged = replacePatternsBounded(output, STAGED_REPLACEMENTS, maxBytes);
    if (staged === undefined) return undefined;
    const scan = scanSecretText(staged);
    const pass = readPass(staged, scan, finalSpans(staged, scan), staged.length);
    const rendered = replaceSpansBounded(staged, pass.spans, maxBytes);
    if (rendered === undefined) return undefined;
    if (rendered === output || (count === 0 && !pass.unsettled)) return rendered;
    output = rendered;
  }
  return retainWithinBytes(SENTINEL, maxBytes);
};
