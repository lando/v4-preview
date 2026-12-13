import { StateStoreError } from "@lando/sdk/errors";
import { Schema } from "effect";

const Remediation = Schema.NonEmptyString.check(Schema.isPattern(/\S/u));

/**
 * Private tagged failure for every source-store operation. Consumers map to
 * domain errors (`LandofileIncludeError`, `RecipeSourceError`,
 * `PluginPackageOperationError`) so user-facing tags stay stable.
 */
export class SourceAcquisitionError extends Schema.TaggedError<SourceAcquisitionError>()(
  "SourceAcquisitionError",
  {
    message: Schema.String,
    source: Schema.String,
    kind: Schema.Literals([
      "invalid-locator",
      "missing-executable",
      "not-found",
      "version-not-found",
      "auth",
      "fetch-failed",
      "integrity-mismatch",
      "integrity-missing",
      "checksum-mismatch",
      "extract-failed",
      "offline-miss",
      "cache",
    ]),
    remediation: Remediation,
    expected: Schema.optionalKey(Schema.String),
    actual: Schema.optionalKey(Schema.String),
    transient: Schema.optionalKey(Schema.Literal(true)),
    phase: Schema.optionalKey(Schema.Literals(["metadata", "download"])),
  },
) {}

const URL_SPAN = /[a-z][a-z\d+.-]*:\/\/[^\s]+/giu;

const CLOSING_WRAPPER: Readonly<Record<string, string>> = {
  "'": "'",
  '"': '"',
  "<": ">",
  "(": ")",
  "[": "]",
};

const stripUrlCredentials = (raw: string): string => {
  const schemeEnd = raw.indexOf("://") + 3;
  try {
    const url = new URL(raw);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    const formatted = url.toString();
    // Avoid synthesizing a trailing `/` on origin-only URLs (`http://host:8080`).
    const queryOrHash = raw.search(/[?#]/u);
    const beforeQuery = queryOrHash >= 0 ? raw.slice(schemeEnd, queryOrHash) : raw.slice(schemeEnd);
    return !beforeQuery.includes("/") && formatted.endsWith("/") ? formatted.slice(0, -1) : formatted;
  } catch (cause) {
    if (!(cause instanceof TypeError)) throw cause;
    let authorityEnd = raw.length;
    for (let index = schemeEnd; index < raw.length; index += 1) {
      const code = raw.charCodeAt(index);
      if (code === 47 || code === 63 || code === 35) {
        authorityEnd = index;
        break;
      }
    }
    const lastAt = raw.lastIndexOf("@", authorityEnd - 1);
    const withoutUserinfo = lastAt >= schemeEnd ? `${raw.slice(0, schemeEnd)}${raw.slice(lastAt + 1)}` : raw;
    return withoutUserinfo.replace(/[?#].*$/u, "");
  }
};

const TRAILING_SENTENCE_PUNCTUATION = /[,.:;)\]}]/u;

const countChar = (text: string, end: number, char: string): number => {
  let count = 0;
  for (let index = 0; index < end; index += 1) {
    if (text[index] === char) count += 1;
  }
  return count;
};

const isUnwrappedTrailingPunctuation = (candidate: string, trimEnd: number): boolean => {
  const char = candidate[trimEnd - 1];
  if (char === undefined || !TRAILING_SENTENCE_PUNCTUATION.test(char)) return false;
  if (char === "]") return countChar(candidate, trimEnd, "]") > countChar(candidate, trimEnd, "[");
  if (char === ")") return countChar(candidate, trimEnd, ")") > countChar(candidate, trimEnd, "(");
  return true;
};

// Locator forms without `scheme://` that can still carry `user:password@`: protocol-relative `//`
// and UNC `\\` tokens, and scp-style `user:password@host:path`, whose password may hold `/`.
const SEPARATOR_TOKEN = /(?<=^|[\s'"<([])(?:\/\/|\\\\)\S+/gu;
const SCP_USERINFO =
  /(?<=^|[\s'"<([])(?![a-z][a-z\d+.-]*:\/\/)[^\s@:/\\'"<>()[\]]+:\S*@(?=(?:\[[^\]\s]+\]|(?!sha(?:256|384|512):)[^\s@:/\\]+):)/giu;

const stripSeparatorToken = (token: string): string => {
  const rest = token.slice(2);
  const authority = rest.split(/[/\\?#]/u, 1)[0] ?? "";
  // A password holding `/` ends the authority early, so a `:` before a later `@` marks userinfo too.
  const colon = rest.indexOf(":");
  const at = authority.includes("@")
    ? authority.lastIndexOf("@")
    : colon >= 0 && rest.lastIndexOf("@") > colon
      ? rest.lastIndexOf("@")
      : -1;
  const stripped = `${token.slice(0, 2)}${rest.slice(at + 1)}`;
  return token.startsWith("//") ? stripped.replace(/[?#][^\s'")\]>]*/u, "") : stripped;
};

const stripUrlSpans = (source: string): string =>
  source.replace(URL_SPAN, (raw, offset: number, full: string) => {
    const opener = offset > 0 ? full[offset - 1] : undefined;
    const closer = opener === undefined ? undefined : CLOSING_WRAPPER[opener];
    let candidate = raw;
    let suffix = "";
    if (closer !== undefined) {
      let trimEnd = candidate.length;
      while (
        trimEnd > 0 &&
        TRAILING_SENTENCE_PUNCTUATION.test(candidate[trimEnd - 1] ?? "") &&
        candidate[trimEnd - 1] !== closer
      ) {
        trimEnd -= 1;
      }
      if (trimEnd > 0 && candidate[trimEnd - 1] === closer) {
        const splitAt = trimEnd - 1;
        suffix = candidate.slice(splitAt);
        candidate = candidate.slice(0, splitAt);
      }
    } else {
      let trimEnd = candidate.length;
      while (trimEnd > 0 && isUnwrappedTrailingPunctuation(candidate, trimEnd)) {
        trimEnd -= 1;
      }
      if (trimEnd < candidate.length) {
        suffix = candidate.slice(trimEnd);
        candidate = candidate.slice(0, trimEnd);
      }
    }
    return `${stripUrlCredentials(candidate)}${suffix}`;
  });

export const displaySource = (source: string): string =>
  stripUrlSpans(source).replace(SEPARATOR_TOKEN, stripSeparatorToken).replace(SCP_USERINFO, "");

const GIT_AUTH_SIGNATURE =
  /Authentication failed|could not read (?:Username|Password)|Permission denied \(publickey|terminal prompts disabled|HTTP Basic: Access denied|returned error: (?:401|403)\b/iu;
// Network conditions a later attempt can outlive; anything else from host Git is not retried.
const GIT_TRANSIENT_SIGNATURE =
  /Connection timed out|Operation timed out|Connection refused|Network is unreachable|No route to host|Connection reset by peer|Temporary failure in name resolution|Could not resolve host/iu;

const causeKind = (cause: unknown): string | undefined =>
  typeof cause === "object" && cause !== null && "kind" in cause && typeof cause.kind === "string"
    ? cause.kind
    : undefined;

export const acquisitionError = (
  kind: SourceAcquisitionError["kind"],
  source: string,
  cause: unknown,
): SourceAcquisitionError => {
  if (cause instanceof SourceAcquisitionError)
    return new SourceAcquisitionError({
      kind: cause.kind,
      source: displaySource(cause.source),
      message: displaySource(cause.message),
      remediation: displaySource(cause.remediation),
      ...(cause.expected === undefined ? {} : { expected: displaySource(cause.expected) }),
      ...(cause.actual === undefined ? {} : { actual: displaySource(cause.actual) }),
      ...(cause.transient === undefined ? {} : { transient: cause.transient }),
      ...(cause.phase === undefined ? {} : { phase: cause.phase }),
    });
  const message =
    cause instanceof StateStoreError ? cause.message : cause instanceof Error ? cause.message : String(cause);
  const strippedMessage = displaySource(message);
  const remediation =
    cause instanceof StateStoreError
      ? cause.remediation
      : typeof cause === "object" &&
          cause !== null &&
          "remediation" in cause &&
          typeof cause.remediation === "string"
        ? cause.remediation
        : "Check the source coordinates, credentials and cache permissions, then retry.";
  const transportKind = causeKind(cause);
  let mappedKind: SourceAcquisitionError["kind"] = kind;
  let phase: SourceAcquisitionError["phase"];
  if (transportKind === "package-not-found") mappedKind = "not-found";
  else if (transportKind === "version-not-found") mappedKind = "version-not-found";
  else if (Schema.is(SourceAcquisitionError.fields.kind)(transportKind)) mappedKind = transportKind;
  else if (transportKind === "download-failed" || transportKind === "registry-failed") {
    mappedKind = "fetch-failed";
    phase = transportKind === "download-failed" ? "download" : "metadata";
  } else if (kind === "fetch-failed" && GIT_AUTH_SIGNATURE.test(message.replace(URL_SPAN, "")))
    mappedKind = "auth";
  const transient = mappedKind === "fetch-failed" && GIT_TRANSIENT_SIGNATURE.test(message);

  return new SourceAcquisitionError({
    kind: mappedKind,
    source: displaySource(source),
    message: strippedMessage,
    remediation: displaySource(remediation),
    ...(transient ? { transient: true } : {}),
    ...(phase === undefined ? {} : { phase }),
  });
};
