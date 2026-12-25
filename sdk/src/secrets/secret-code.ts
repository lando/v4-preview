/**
 * Values that are plainly program text, a type, or a count, so they hold no secret.
 *
 * Compiler errors and stack traces quote source lines such as `const token = readToken(input);`. Each rule
 * here names one shape a credential does not take; every other value after a secret name stays masked.
 */
import { isAssignmentStop, isBlank, isQuoteCode } from "./secret-lexeme.ts";
import { isSignedQueryName, nameSegments } from "./secret-names.ts";

const isLineEnd = (code: number): boolean => Number.isNaN(code) || code === 10 || code === 13;

/** `==`, `===`, `=~`, or `=>` before a blank, so the operator is all that a mask would hide. */
const OPERATOR = /(?:={2,3}|=~|=>)(?=\s|$)/uy;
/** `requests==2.31.0`, as pip prints a pinned release. */
const VERSION_PIN = /==\d+(?:\.\d+)+(?=[\s,;]|$)/uy;

const matchesAt = (pattern: RegExp, text: string, at: number): boolean => {
  pattern.lastIndex = at;
  return pattern.test(text);
};

/** True when the `=` at `at` starts a comparison, an arrow, or a version pin instead of assigning. */
export const isOperator = (text: string, at: number): boolean =>
  matchesAt(OPERATOR, text, at) || matchesAt(VERSION_PIN, text, at);

const OPENING_BRACKETS = /^[([{]+$/u;
/** A structure's first line goes on with a blank or a quote, or closes at once. */
const BRACKET_FOLLOWERS = /["'\s]|[)\]}]+(?:[\s,;]|$)|$/uy;
const KEYWORD = /^(?:new|await|async|function|typeof|yield)$/u;
const PATH = /[A-Za-z_$][\w$]*(?:(?:\??\.|->|::)[A-Za-z_$][\w$]*)*(?=[([])/uy;
const MEMBERS = /(?:(?:\??\.|->|::)[A-Za-z_$][\w$]*)*/uy;
/** Nothing here appears in the arguments of an ordinary call: quotes, flags, and `2b`, which is no number. */
const NOT_ARGUMENTS = /["'`@#%^~\\]|--|(?<![\w$])\d+[A-Za-z_]/u;
/** What may follow the call, or the bracket it leaves open at the end of the line. */
const CALL_FOLLOWERS = /^(?:[\s;,()[\]}]|$)/u;
const ASSIGNED_NAME = /(?<![\w.-])[\w.-]+(?=\s*=)/gu;
/** Longer calls stay masked, so no pattern here reads past this and one line's cost stays linear. */
const MAX_CALL = 256;

/** The end of the brackets opened at `at`, or -1 when they do not close on this line. */
const bracketsEnd = (text: string, at: number): number => {
  const closers: string[] = [];
  for (let index = at; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (char === "(") closers.push(")");
    else if (char === "[") closers.push("]");
    else if (char === "{") closers.push("}");
    else if (char === ")" || char === "]" || char === "}") {
      if (closers.pop() !== char) return -1;
      if (closers.length === 0) return index + 1;
    } else if (isLineEnd(text.charCodeAt(index))) return -1;
  }
  return -1;
};

/** `path(…)` or `path[…]`, chained, closed on this line or with nothing after an opening bracket. */
const isCall = (text: string): boolean => {
  if (!matchesAt(PATH, text, 0)) return false;
  let end = PATH.lastIndex;
  while (text.charAt(end) === "(" || text.charAt(end) === "[") {
    if (isLineEnd(text.charCodeAt(end + 1))) break;
    end = bracketsEnd(text, end);
    if (end === -1) return false;
    matchesAt(MEMBERS, text, end);
    end = MEMBERS.lastIndex;
  }
  // At the cut, what follows is unknown.
  if (end + 1 >= MAX_CALL || !CALL_FOLLOWERS.test(text.slice(end, end + 1))) return false;
  const call = text.slice(0, end);
  return (
    !NOT_ARGUMENTS.test(call) &&
    !Array.from(call.matchAll(ASSIGNED_NAME), ([name]) => name).some(isSignedQueryName)
  );
};

/**
 * True when the bare value `text.slice(start, end)`, with blanks around its `=`, is program text. The mask
 * would hide only its first word, so the text after it is scanned as before either way.
 */
export const isCodeValue = (text: string, start: number, end: number): boolean => {
  const value = text.slice(start, end);
  const next = text.charCodeAt(end);
  if (OPENING_BRACKETS.test(value)) return matchesAt(BRACKET_FOLLOWERS, text, end);
  if (KEYWORD.test(value)) return isBlank(next) && !isLineEnd(text.charCodeAt(end + 1));
  return isCall(text.slice(start, start + MAX_CALL));
};

const QUOTED = /"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|`[^`\r\n]*`/u;
const PLAIN = /[^"'`\r\n()[\]{}]/u;
const NESTED = `[([{](?:${QUOTED.source}|${PLAIN.source})*[)\\]}]`;
const ARGUMENTS = `[([](?:${QUOTED.source}|${PLAIN.source}|${NESTED})*[)\\]]`;
const CALLS = new RegExp(`^${PATH.source}(?:${ARGUMENTS}${MEMBERS.source})+`, "u");

/** The end of a call that holds its secret in quotes: `SecretStr("…")`. */
export const quotedCallEnd = (text: string, start: number): number | undefined => {
  const call = CALLS.exec(text.slice(start, start + MAX_CALL))?.[0] ?? "";
  return QUOTED.test(call) ? start + call.length : undefined;
};

const NULL_LIKE = /^(?:null|undefined|None|nil|true|false|NaN)\)*$/u;
const TYPE_NAME =
  "(?:string|number|boolean|bool|bigint|symbol|object|unknown|any|void|never|undefined|null|nil|None|str|int|float|bytes|String)(?:\\[\\])*";
const TYPE = new RegExp(`^${TYPE_NAME}(?:\\s*\\|\\s*${TYPE_NAME})*[,;]?$`, "u");
const YAML_TAG = /^(?:!reset(?: null)?|!override)$/u;
const COUNT = /^(\\*["']?)\d+(?:\.\d+)?\1\)*$/u;
const COUNT_NAME = /(?:^|\.)tokens$|(?:^|\.)tokens?\.(?:counts?|used|usage|limit|budget|total|remaining)$/u;

/** True for a number of tokens, as language models and parsers print it: `prompt_tokens`, `tokenCount`. */
export const isTokenCount = (name: string, value: string): boolean =>
  COUNT.test(value) && COUNT_NAME.test(nameSegments(name).join("."));

/** The same rule for a structured or collected value, so text and data agree. */
export const isTokenCountField = (name: string, value: unknown): boolean =>
  (typeof value === "number" || typeof value === "string") && isTokenCount(name, String(value));

/** True when an output field may show a count of tokens. One spelled like a registered secret is masked. */
export const isReadableTokenCount = (
  name: string,
  value: unknown,
  redactString: (text: string) => string,
): boolean => isTokenCountField(name, value) && redactString(String(value)) === String(value);

/** A bare value after `=` that says there is no secret. */
export const isEmptyLiteral = (value: string): boolean => NULL_LIKE.test(value);

/** The whole of a `key: value` line that opens a structure, names a type, or resets the key. */
export const isDeclaration = (value: string): boolean =>
  OPENING_BRACKETS.test(value) || TYPE.test(value) || YAML_TAG.test(value);

const SYMBOLS = /^(\\*["'])[^\p{L}\p{N}\s\\]{1,3}\1$/u;

/** A quoted punctuation token, as a parser reports one: `Unexpected token: "<"`. */
export const isQuotedSymbol = (value: string, terminator: number): boolean =>
  SYMBOLS.test(value) &&
  (Number.isNaN(terminator) || (isAssignmentStop(terminator) && !isQuoteCode(terminator)));
