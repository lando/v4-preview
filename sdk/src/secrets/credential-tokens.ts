/**
 * Credentials recognized by their published format alone, whatever name holds them.
 *
 * Each entry is a vendor prefix, its alphabet, and a length only a real token reaches; nothing is guessed
 * from entropy. An AWS access key id is absent because it identifies a key without authenticating.
 */
import type { BoundedPatternReplacement } from "./bounded-redaction.ts";
import { SENTINEL } from "./secret-lexeme.ts";
import type { SecretSpan } from "./secret-spans.ts";

const FORMATS = [
  // GitHub: classic tokens, then the installation token that wraps a JWT, then fine-grained ones.
  "gh[opru]_[A-Za-z0-9]{36,}",
  "ghs_(?=[\\w.-]{36})[\\w-]+(?:\\.[\\w-]+)*",
  "github_pat_\\w{82,}",
  // GitLab: the routable form ends in `.<version><length><checksum>`.
  "glpat-[\\w-]{20,}(?:\\.[a-z0-9]+)*",
  "xox[abceoprs]-\\d[A-Za-z0-9-]{15,}",
  "[rs]k_(?:live|test)_[A-Za-z0-9]{24,}",
  "npm_[A-Za-z0-9]{36,}",
  "sk-ant-[a-z]+\\d+-[\\w-]{32,}",
  "sk-(?:proj|svcacct)-[\\w-]{40,}",
  "sk-[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20,}",
  "AIza[\\w-]{35}(?![\\w-])",
  "SG\\.[\\w-]{22}\\.[\\w-]{43,}",
  "shpat_[a-fA-F0-9]{32,}",
  "pypi-AgE[\\w-]{50,}",
] as const;

/**
 * Text each format above must contain. Ordinary output rarely has any, so this search spares it the costlier
 * pattern. Four-character alternatives without a leading `s` let the engine skip ahead through plain logs.
 */
const MARKER =
  /ghp_|gho_|ghr_|ghu_|ghs_|github_pat_|glpat-|xox[a-z]-|k_live_|k_test_|npm_|k-ant-|k-proj-|k-svcacct-|T3BlbkFJ|AIza|SG\.[\w-]|hpat_|pypi-AgE/u;

/** The token starts a word; an escape letter (`\n`), a percent escape, and a color code end the text before it. */
const WORD_START = "(?:(?<!\\w)|(?<=\\\\[nrt]|%[0-9A-Fa-f]{2}|\\[[0-9;]{0,16}m))";
/** One repeated character after the prefix is a documentation placeholder. */
const NOT_PLACEHOLDER = "(?![a-z]+(?:[_-][a-z0-9]{1,6}){0,2}[_-]([A-Za-z0-9])\\1+(?![\\w-]))";

const SOURCE = `${WORD_START}${NOT_PLACEHOLDER}(?:${FORMATS.join("|")})`;
const TOKEN = new RegExp(SOURCE, "u");
const TOKENS = new RegExp(SOURCE, "gu");

/** True when `text` holds a credential in a well-known vendor format. */
export const holdsCredentialToken = (text: string): boolean => MARKER.test(text) && TOKEN.test(text);

export const CREDENTIAL_TOKEN_REPLACEMENT: BoundedPatternReplacement = { pattern: TOKENS, replace: SENTINEL };

export const redactCredentialTokens = (text: string): string =>
  MARKER.test(text) ? text.replace(TOKENS, SENTINEL) : text;

export const credentialTokenSpans = (text: string): SecretSpan[] =>
  MARKER.test(text)
    ? Array.from(text.matchAll(TOKENS), (match) => ({
        start: match.index,
        end: match.index + match[0].length,
        replacement: SENTINEL,
      }))
    : [];
