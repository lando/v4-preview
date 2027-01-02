import { GitTransportError, isGitAuthFailure, isTransientGitFailure } from "@lando/git/transport-error";
import { displaySource } from "@lando/redaction/source-url";
import {
  DownloadFetchError,
  HostApprovalRequiredError,
  RecipeSourceError,
  StateStoreError,
} from "@lando/sdk/errors";
import { Schema } from "effect";

export { displaySource } from "@lando/redaction/source-url";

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
    hostApproval: Schema.optionalKey(HostApprovalRequiredError),
    phase: Schema.optionalKey(Schema.Literals(["metadata", "download"])),
    retryAfterMs: Schema.optionalKey(Schema.Number),
    cause: Schema.optionalKey(Schema.Unknown),
  },
) {}

const causeKind = (cause: unknown): string | undefined =>
  typeof cause === "object" && cause !== null && "kind" in cause && typeof cause.kind === "string"
    ? cause.kind
    : undefined;

const causeRetryAfterMs = (cause: unknown): number | undefined =>
  typeof cause === "object" &&
  cause !== null &&
  "retryAfterMs" in cause &&
  typeof cause.retryAfterMs === "number" &&
  Number.isFinite(cause.retryAfterMs) &&
  cause.retryAfterMs >= 0
    ? cause.retryAfterMs
    : undefined;

/** Keep an already-redacted `DownloadFetchError` cause across source-store wrapping. */
const preservedDownloadCause = (cause: unknown): DownloadFetchError | undefined => {
  if (cause instanceof DownloadFetchError) return cause;
  if (cause instanceof RecipeSourceError && cause.cause instanceof DownloadFetchError) return cause.cause;
  if (cause instanceof SourceAcquisitionError && cause.cause instanceof DownloadFetchError)
    return cause.cause;
  return undefined;
};

export const acquisitionError = (
  kind: SourceAcquisitionError["kind"],
  source: string,
  cause: unknown,
): SourceAcquisitionError => {
  if (cause instanceof HostApprovalRequiredError)
    return new SourceAcquisitionError({
      kind: "auth",
      source: displaySource(source),
      message: cause.message,
      remediation: cause.remediation,
      hostApproval: cause,
    });
  if (cause instanceof SourceAcquisitionError || cause instanceof GitTransportError) {
    const retryAfterMs = cause instanceof SourceAcquisitionError ? cause.retryAfterMs : undefined;
    const downloadCause = preservedDownloadCause(cause);
    return new SourceAcquisitionError({
      kind: cause.kind,
      source: displaySource(cause.source),
      message: displaySource(cause.message),
      remediation: displaySource(cause.remediation),
      ...(cause.expected === undefined ? {} : { expected: displaySource(cause.expected) }),
      ...(cause.actual === undefined ? {} : { actual: displaySource(cause.actual) }),
      ...(cause.transient === undefined ? {} : { transient: cause.transient }),
      ...(cause instanceof SourceAcquisitionError && cause.phase !== undefined ? { phase: cause.phase } : {}),
      ...(cause instanceof SourceAcquisitionError && cause.hostApproval !== undefined
        ? { hostApproval: cause.hostApproval }
        : {}),
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      ...(downloadCause === undefined ? {} : { cause: downloadCause }),
    });
  }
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
  } else if (kind === "fetch-failed" && isGitAuthFailure(message)) mappedKind = "auth";
  const transient = mappedKind === "fetch-failed" && isTransientGitFailure(message);
  const retryAfterMs = causeRetryAfterMs(cause);
  const downloadCause = preservedDownloadCause(cause);

  return new SourceAcquisitionError({
    kind: mappedKind,
    source: displaySource(source),
    message: strippedMessage,
    remediation: displaySource(remediation),
    ...(transient ? { transient: true } : {}),
    ...(phase === undefined ? {} : { phase }),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    ...(downloadCause === undefined ? {} : { cause: downloadCause }),
  });
};
