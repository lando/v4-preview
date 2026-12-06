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
  try {
    const url = new URL(raw);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch (cause) {
    if (!(cause instanceof TypeError)) throw cause;
    const schemeEnd = raw.indexOf("://") + 3;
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

export const displaySource = (source: string): string =>
  source.replace(URL_SPAN, (raw, offset: number, full: string) => {
    const opener = offset > 0 ? full[offset - 1] : undefined;
    const closer = opener === undefined ? undefined : CLOSING_WRAPPER[opener];
    let candidate = raw;
    let suffix = "";
    if (closer !== undefined) {
      let trimEnd = candidate.length;
      while (
        trimEnd > 0 &&
        /[,.:;)\]}]/u.test(candidate[trimEnd - 1] ?? "") &&
        candidate[trimEnd - 1] !== closer
      ) {
        trimEnd -= 1;
      }
      if (trimEnd > 0 && candidate[trimEnd - 1] === closer) {
        const splitAt = trimEnd - 1;
        suffix = candidate.slice(splitAt);
        candidate = candidate.slice(0, splitAt);
      }
    }
    return `${stripUrlCredentials(candidate)}${suffix}`;
  });

const GIT_AUTH_SIGNATURE =
  /Authentication failed|could not read (?:Username|Password)|Permission denied \(publickey|terminal prompts disabled|HTTP Basic: Access denied|returned error: (?:401|403)\b/iu;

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

  return new SourceAcquisitionError({
    kind: mappedKind,
    source: displaySource(source),
    message: strippedMessage,
    remediation: displaySource(remediation),
    ...(phase === undefined ? {} : { phase }),
  });
};
