/** Vocabulary shared by key masking, value discovery, and textual secret grammars. */
const STRONG_WORDS = ["password", "passwd", "secret", "token", "credential", "bearer", "apikey"] as const;
const WEAK_WORDS = new Set(["key", "keys", "pass"]);
const ENV_ALIASES = new Set(["rediscli_auth"]);
// A structural `key` is usually an identity or file path (cacheKey, certs.key); these qualifiers make it key material.
const KEY_QUALIFIERS = new Set([
  "api",
  "auth",
  "secret",
  "private",
  "access",
  "signing",
  "encryption",
  "master",
]);

// The transcript space-delimited grammar also admits separated API keys.
export const SECRET_WORD_SOURCE = STRONG_WORDS.map((word) => (word === "apikey" ? "api[_-]?key" : word)).join(
  "|",
);
/** Keeps a query separator out of an assignment name (`?token=` is a query, not an assignment). */
export const SECRET_ASSIGNMENT_LEFT_BOUNDARY_SOURCE = "(?<![?&A-Za-z0-9_.-])";
/**
 * Names that are secret only as a whole name: `auth`, `authorization`, and
 * `authtoken`. As a substring `auth` would also match `oauth`, which is not a
 * credential, so the recognizer and every name grammar share this source and
 * accept it only as the complete name.
 */
const SECRET_WHOLE_NAME_SOURCE = "auth(?:token|orization)?";
const CASE_BOUNDARY_SOURCE = "(?:(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z]))";
const SEGMENT_START_SOURCE = `(?:^|(?<=[._-])|${CASE_BOUNDARY_SOURCE})`;
const SEGMENT_SEPARATOR_SOURCE = `[._-]+|${CASE_BOUNDARY_SOURCE}`;
const SEGMENT_SEPARATOR = new RegExp(SEGMENT_SEPARATOR_SOURCE, "u");

// Fold letters without making the case boundaries case-insensitive. Kelvin
// sign lowercases to k, but does not participate in ASCII case boundaries.
const wholeSegmentSource = (word: string): string =>
  [...word]
    .map((letter) => (letter === "k" ? "[kKK]" : `[${letter}${letter.toUpperCase()}]`))
    .join(`(?!${CASE_BOUNDARY_SOURCE})`);

const PLURAL_SOURCE = `(?:(?!${CASE_BOUNDARY_SOURCE})[sS])?`;
const KEY_SEGMENT_SOURCE = `${wholeSegmentSource("key")}${PLURAL_SOURCE}`;
const AUTH_KEY = "authkey";

/**
 * Two whole segments at the end of the name (`private_key`, `accessKey`).
 * `oauth_key` and `accesskey` have no qualifier segment; `private_key_id`
 * names a key rather than holding one.
 */
const QUALIFIED_KEY_SOURCE = [
  SEGMENT_START_SOURCE,
  `(?:${[...KEY_QUALIFIERS].map(wholeSegmentSource).join("|")})`,
  `(?:${SEGMENT_SEPARATOR_SOURCE})`,
  `${KEY_SEGMENT_SOURCE}[._-]*$`,
].join("");

// These are credential terms independently of the trailing qualified-key rule.
// Unlike accesskey (an HTML attribute), their joined spellings hold credentials.
const JOINED_KEY_TERMS = [AUTH_KEY, "privatekey", "signingkey", "encryptionkey", "masterkey"] as const;
const JOINED_KEY_SOURCE = `${SEGMENT_START_SOURCE}(?i:${JOINED_KEY_TERMS.join("|")})(?i:s)?[._-]*$`;
// The historical `api_key`/`api-key` spelling allows any suffix, but not a glued qualifier.
const API_KEY_SOURCE = `${SEGMENT_START_SOURCE}${wholeSegmentSource("api")}[_-](?i:key)`;

export const SECRET_FIELD_PATTERN = new RegExp(
  `(?i:${STRONG_WORDS.join("|")})|^(?i:${SECRET_WHOLE_NAME_SOURCE})$|${QUALIFIED_KEY_SOURCE}|${JOINED_KEY_SOURCE}|${API_KEY_SOURCE}`,
  "u",
);

/** Every character an assignment name may contain. */
const NAME_CHAR_SOURCE = "A-Za-z0-9_.-";

/**
 * A whole assignment name that contains a secret word, consumed as one maximal
 * run. Pair it with the left boundary above.
 *
 * The membership test is a zero-width lookahead and the name is then consumed
 * once, so a long run of repeated secret words (`tokentokentoken…`) cannot
 * backtrack through suffixes: only the run's start is a candidate after the
 * left boundary, and each attempt costs at most one scan.
 */
export const SECRET_ASSIGNMENT_NAME_SOURCE = `(?=[${NAME_CHAR_SOURCE}]*(?:${SECRET_WORD_SOURCE})|${SECRET_WHOLE_NAME_SOURCE}(?![${NAME_CHAR_SOURCE}]))[${NAME_CHAR_SOURCE}]+`;

// Whole segments only. Guessing suffixes (PGPASSWORD, MYSQL_PWD) collects host defaults such as GitHub's
// Windows-image PGPASSWORD=root, which then masks "root" in every line of output.
const STRONG_SEGMENTS = new Set(
  [...STRONG_WORDS, AUTH_KEY, "authtoken"].flatMap((word) => [word, `${word}s`]),
);
const ENV_SEGMENTS = new Set([...STRONG_SEGMENTS, ...WEAK_WORDS]);
/** Lowercase name segments split at `._-`, camelCase, and acronym boundaries (`NEXT_PUBLIC_API_TOKEN`, `kcBootstrapAdmin`). */
export const nameSegments = (name: string): readonly string[] =>
  name
    .split(SEGMENT_SEPARATOR)
    .filter((segment) => segment.length > 0)
    .map((segment) => segment.toLowerCase());

/**
 * Broad substring matching plus a qualified trailing `key`: a false positive
 * masks only its own structured field.
 */
export const isSecretFieldName = (name: string): boolean => SECRET_FIELD_PATTERN.test(name);

/**
 * A signed-query key: the broad field vocabulary plus the signature words,
 * which the field recognizer deliberately leaves out. The signature words count
 * as a whole segment, so `?sig=` and `?X-Amz-Signature=` mask while `?design=`
 * stays readable.
 */
export const isSignedQueryName = (name: string): boolean =>
  isSecretFieldName(name) ||
  nameSegments(name).some((segment) => segment === "sig" || segment === "signature");

/** Precise env/label discovery: a strong or weak whole segment, or a whole-name alias. */
export const isSecretEnvName = (name: string): boolean =>
  ENV_ALIASES.has(name.toLowerCase()) ||
  [...name.toLowerCase().split(/[._-]+/u), ...nameSegments(name)].some((segment) =>
    ENV_SEGMENTS.has(segment),
  );

/** Structural discovery requires a sensitive last segment; a bare `key` counts only when qualified. */
export const isSecretStructuralName = (name: string): boolean => {
  const parts = nameSegments(name);
  const last = parts.at(-1);
  if (last === undefined) return false;
  if (STRONG_SEGMENTS.has(last)) return true;
  const qualifier = parts.at(-2);
  return (last === "key" || last === "keys") && qualifier !== undefined && KEY_QUALIFIERS.has(qualifier);
};

/** The built-in secret store reads variables with this prefix, so naming one declares its value a secret. */
export const DEFAULT_SECRET_ENV_PREFIX = "LANDO_SECRET_";

const TOKENS_COUNTED = "tokens?\\.(?:counts?|used|usage|limit|budget|total|remaining)";
const COUNT_NAME = new RegExp(`(?:^|\\.)(?:tokens|${TOKENS_COUNTED})$`, "u");

/** A name that reads as a number of tokens: `prompt_tokens`, `tokenCount`. */
export const isTokenCountName = (name: string): boolean =>
  COUNT_NAME.test(nameSegments(name).join(".")) && !name.includes(DEFAULT_SECRET_ENV_PREFIX);

/** Words that language model APIs put before `tokens`; `max_new_tokens` is a limit, `new_tokens` need not be. */
const COUNTED_TOKENS =
  "(?:max|min|total|num|prompt|completion|input|output|context|cached|reasoning|used|remaining|budget|limit|(?:max|min)\\.new)\\.tokens";
const COUNT_INPUT_NAME = new RegExp(`(?:^|\\.)(?:${COUNTED_TOKENS}|${TOKENS_COUNTED})$`, "u");

/** An input name known to count tokens, whatever its value: `max-tokens`, but not `github-tokens`. */
export const isCountInputName = (name: string): boolean =>
  COUNT_INPUT_NAME.test(nameSegments(name).join(".")) && !name.includes(DEFAULT_SECRET_ENV_PREFIX);

/**
 * An input whose name alone makes every value secret. Its value is unknown when it is asked for, so only a name
 * known to count tokens is let through.
 */
export const isSecretInputName = (name: string): boolean => isSecretEnvName(name) && !isCountInputName(name);
