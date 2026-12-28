/**
 * The command-line form `--password value`, as shells and failed-command messages print it.
 *
 * A flag is as often named in prose or followed by another argument, so a bare value is masked only when it
 * looks like a credential.
 */
import { REDACTED } from "./redactor.ts";
import { isTokenCount } from "./secret-code.ts";
import {
  type ScanContext,
  type SecretConstruct,
  closesEnclosingQuote,
  enclosingQuoteAt,
  isStructuralRun,
  keptSpan,
  maskedSpan,
  openQuotedConstruct,
} from "./secret-constructs.ts";
import {
  type StopCode,
  countBackslashes,
  isAssignmentStop,
  isBlank,
  isQuoteCode,
  nameRunEnd,
  readQuotedWord,
  readUnquoted,
} from "./secret-lexeme.ts";
import {
  isEmptyQuotedValue,
  isQuotedOrBarePublishedDefault,
  keepsReference,
  looksLikeCredential,
} from "./secret-value-mask.ts";
import { holdsTerminalSequence } from "./terminal-text.ts";

const DASH = 45;
const BACKTICK = 96;
/** A shell word, or the end of the Markdown code around the command. */
const isFlagStop: StopCode = (code) => isAssignmentStop(code) || code === BACKTICK;
/** `Bearer S`: the credential is the word after the scheme. */
const AUTH_SCHEME = /^(?:bearer|basic|token)$/iu;
/** `docker build --secret id=npm,src=.npmrc` names a secret, it does not hold one. */
const SECRET_MOUNT = /^(?:id|type)=/u;
/** `<your-password>`, `YOUR_TOKEN`, and the type `docker build --help` prints say what to write there. */
const USAGE = /^(?:<[^<>]*>|[A-Z]+(?:_[A-Z]+)+|stringArray)[)\]}.,:;!?]*$/u;

/** A word without the brackets and sentence punctuation around it: `(see`, `<token>`, `flag.` */
const bareWord = (raw: string): string => {
  let start = 0;
  let end = raw.length;
  while (start < end && "([<{".includes(raw.charAt(start))) start += 1;
  while (end > start && ")]>}.,:;!?".includes(raw.charAt(end - 1))) end -= 1;
  return raw.slice(start, end);
};

/** Where the credential after a flag starts, past blanks and one auth scheme. */
const valueStartAfter = (text: string, at: number): number => {
  let start = at;
  while (isBlank(text.charCodeAt(start))) start += 1;
  const schemeEnd = nameRunEnd(text, start);
  if (!isBlank(text.charCodeAt(schemeEnd)) || !AUTH_SCHEME.test(text.slice(start, schemeEnd))) return start;
  start = schemeEnd;
  while (isBlank(text.charCodeAt(start))) start += 1;
  return start;
};

export const matchFlag = (
  text: string,
  runStart: number,
  runEnd: number,
  name: string,
  context?: ScanContext,
): SecretConstruct | undefined => {
  if (!name.startsWith("--") || !isBlank(text.charCodeAt(runEnd)) || !isStructuralRun(name)) return undefined;
  const valueStart = valueStartAfter(text, runEnd);
  const isQuoted = isQuoteCode(text.charCodeAt(valueStart + countBackslashes(text, valueStart)));
  const enclosing = isQuoted ? enclosingQuoteAt(context, runStart) : undefined;
  const value = isQuoted
    ? readQuotedWord(text, valueStart, isFlagStop, enclosing)
    : readUnquoted(text, valueStart, isFlagStop);
  if (value === undefined) return undefined;
  if (isQuoted && closesEnclosingQuote(text, valueStart, value, enclosing)) return undefined;
  if ("open" in value) return openQuotedConstruct(text, runStart, valueStart, false);
  // The terminal reading sees the value without its colors.
  if (holdsTerminalSequence(text, valueStart, value.end)) return undefined;
  const raw = text.slice(valueStart, value.end);
  if (
    isEmptyQuotedValue(raw) ||
    isQuotedOrBarePublishedDefault(raw) ||
    isTokenCount(name, raw) ||
    keepsReference(raw, text.charCodeAt(value.end), isFlagStop)
  )
    return keptSpan(runStart, value.end);
  if (!isQuoted) {
    const word = bareWord(raw);
    if (text.charCodeAt(valueStart) === DASH || !/[\p{L}\p{N}]/u.test(word)) return undefined;
    if (!looksLikeCredential(word) || SECRET_MOUNT.test(raw) || USAGE.test(raw)) return undefined;
  }
  return maskedSpan(runStart, valueStart, value.end, REDACTED);
};
