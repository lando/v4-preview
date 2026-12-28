/**
 * Credentials recognized by their published format alone, whatever name holds them.
 *
 * Each entry is a vendor prefix, its alphabet, and a length only a real token reaches; nothing is guessed
 * from entropy. An AWS access key id is absent because it identifies a key without authenticating.
 */
import type { BoundedPatternReplacement } from "./bounded-redaction.ts";
import { SENTINEL } from "./secret-lexeme.ts";
import type { SecretSpan } from "./secret-spans.ts";

/** What the token is, then its prefix and its body. */
const FORMATS: ReadonlyArray<readonly [held: string, prefix: string, body: string]> = [
  ["a GitHub token", "gh[opru]_", "[A-Za-z0-9]{36,}"],
  // An installation token wraps a JWT.
  ["a GitHub token", "ghs_", "(?=[\\w.-]{36})[\\w-]+(?:\\.[\\w-]+)*"],
  ["a GitHub token", "github_pat_", "\\w{82,}"],
  // The routable form ends in `.<version><length><checksum>`, and a job token can be a JWT.
  [
    "a GitLab token",
    "gl(?:pat|dt|rt|rtr|cbt|ptt|oas|ft|imt|agent|soat|ffct|wt|jsrt|hcat)-",
    "[\\w-]{20,}(?:\\.[\\w-]+)*",
  ],
  // `xoxe.` starts a token that rotates.
  ["a Slack token", "(?:xoxe\\.)?x(?:ox[abceoprs]|app)-", "\\d[A-Za-z0-9-]{15,}"],
  ["a Slack token", "xwfp-", "[A-Za-z0-9-]{20,}"],
  ["a Stripe API key", "[rs]k_(?:org_)?(?:live|test)_", "[A-Za-z0-9]{24,}"],
  ["an npm token", "npm_", "[A-Za-z0-9]{36,}"],
  ["an Anthropic API key", "sk-ant-[a-z]+\\d+-", "[\\w-]{32,}"],
  ["an OpenAI API key", "sk-(?:proj|svcacct|admin)-", "[\\w-]{40,}"],
  ["an OpenAI API key", "sk-", "[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20,}"],
  ["a Google API key", "AIza", "[\\w-]{35}(?![\\w-])"],
  ["a SendGrid API key", "SG\\.", "[\\w-]{22}\\.[\\w-]{43,}"],
  ["a Shopify token", "shp(?:at|ca|pa|ss)_", "[a-fA-F0-9]{32,}"],
  ["a PyPI token", "pypi-", "AgE[\\w-]{50,}"],
];

/**
 * A prefix's end with the least that follows it. Ordinary output rarely has either this or a prefix, so the
 * two searches spare it the costlier pattern.
 */
const SHAPE = /[a-z\d][_-][\w.-]{15}|AIza[\w-]{30}|SG\.[\w-]{22}/u;
const PREFIX = new RegExp(FORMATS.map(([, prefix]) => prefix).join("|"), "u");

/** The token starts a word; an escape letter (`\n`) and a percent escape end the text before it. */
const WORD_START = "(?:(?<!\\w)|(?<=\\\\[nrt]|%[0-9A-Fa-f]{2}))";
/** One group for each format's prefix. */
const TOKENS = new RegExp(
  `${WORD_START}(?:${FORMATS.map(([, prefix, body]) => `(${prefix})${body}`).join("|")})`,
  "gu",
);

const mayHoldToken = (text: string): boolean => SHAPE.test(text) && PREFIX.test(text);

const REPEATED = /(.)\1{9}/u;
/** `ghp_xxxxxxxxxx…` and `glpat-your-personal-access-token` stand for a token in documentation. */
const isPlaceholder = (token: string, prefixes: readonly unknown[]): boolean => {
  const prefix = prefixes.find((group) => typeof group === "string");
  return REPEATED.test(token) || !/[A-Z\d]/u.test(token.slice(String(prefix).length));
};

const tokensIn = (text: string): RegExpExecArray[] =>
  mayHoldToken(text)
    ? Array.from(text.matchAll(TOKENS)).filter(([token, ...prefixes]) => !isPlaceholder(token, prefixes))
    : [];

/** What the first credential in a well-known vendor format is, such as `a GitHub token`. */
export const credentialTokenKind = (text: string): string | undefined => {
  const [, ...prefixes] = tokensIn(text)[0] ?? [];
  return FORMATS[prefixes.findIndex((group) => group !== undefined)]?.[0];
};

const mask = (token: string, ...groups: unknown[]): string =>
  isPlaceholder(token, groups.slice(0, FORMATS.length)) ? token : SENTINEL;

export const CREDENTIAL_TOKEN_REPLACEMENT: BoundedPatternReplacement = { pattern: TOKENS, replace: mask };

export const redactCredentialTokens = (text: string): string =>
  mayHoldToken(text) ? text.replace(TOKENS, mask) : text;

export const credentialTokenSpans = (text: string): SecretSpan[] =>
  tokensIn(text).map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
    replacement: SENTINEL,
  }));
