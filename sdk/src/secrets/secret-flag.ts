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
  readQuotedWord,
  readUnquoted,
} from "./secret-lexeme.ts";
import {
  isEmptyQuotedValue,
  isQuotedOrBarePublishedDefault,
  keepsReference,
  looksLikeCredential,
} from "./secret-value-mask.ts";

const DASH = 45;
const BACKTICK = 96;
/** A shell word, or the end of the Markdown code around the command. */
const isFlagStop: StopCode = (code) => isAssignmentStop(code) || code === BACKTICK;
/** `docker build --secret id=npm,src=.npmrc` names a secret, it does not hold one. */
const SECRET_MOUNT = /^(?:id|type)=/u;

/** A word without the brackets and sentence punctuation around it: `(see`, `<token>`, `flag.` */
const bareWord = (raw: string): string => {
  let start = 0;
  let end = raw.length;
  while (start < end && "([<{".includes(raw.charAt(start))) start += 1;
  while (end > start && ")]>}.,:;!?".includes(raw.charAt(end - 1))) end -= 1;
  return raw.slice(start, end);
};

export const matchFlag = (
  text: string,
  runStart: number,
  runEnd: number,
  name: string,
  context?: ScanContext,
): SecretConstruct | undefined => {
  if (!name.startsWith("--") || !isBlank(text.charCodeAt(runEnd)) || !isStructuralRun(name)) return undefined;
  let valueStart = runEnd + 1;
  while (isBlank(text.charCodeAt(valueStart))) valueStart += 1;
  const isQuoted = isQuoteCode(text.charCodeAt(valueStart + countBackslashes(text, valueStart)));
  const enclosing = isQuoted ? enclosingQuoteAt(context, runStart) : undefined;
  const value = isQuoted
    ? readQuotedWord(text, valueStart, isFlagStop, enclosing)
    : readUnquoted(text, valueStart, isFlagStop);
  if (value === undefined) return undefined;
  if (isQuoted && closesEnclosingQuote(text, valueStart, value, enclosing)) return undefined;
  if ("open" in value) return openQuotedConstruct(text, runStart, valueStart, false);
  const raw = text.slice(valueStart, value.end);
  if (
    isEmptyQuotedValue(raw) ||
    isQuotedOrBarePublishedDefault(raw) ||
    keepsReference(raw, text.charCodeAt(value.end), isFlagStop)
  )
    return keptSpan(runStart, value.end);
  if (!isQuoted) {
    const word = bareWord(raw);
    if (text.charCodeAt(valueStart) === DASH || !/[\p{L}\p{N}]/u.test(word)) return undefined;
    if (!looksLikeCredential(word) || SECRET_MOUNT.test(raw) || isTokenCount(name, raw)) return undefined;
  }
  return maskedSpan(runStart, valueStart, value.end, REDACTED);
};
