/**
 * Error mapping for the verified-artifact Downloader.
 */
import {
  DownloadChecksumError,
  DownloadFetchError,
  DownloadPersistError,
  DownloadSizeMismatchError,
  HttpTrustError,
  RedirectError,
} from "@lando/sdk/errors";
import type { Redactor } from "@lando/sdk/secrets";
import type { DownloadError } from "@lando/sdk/services";
import type { VerifiedStreamError } from "@lando/sdk/verified-stream";
import { Schema } from "effect";
import type * as HttpClientError from "effect/http/HttpClientError";

import { type DownloadSource, fetchFailure } from "./downloader-failure.ts";
import { retryAfterMsFor } from "./downloader-retry-after.ts";
import { withoutFetchVerboseHint } from "./fetch-message.ts";
import { CaPemLoadError, NetworkTrustResolutionError } from "./network-trust.ts";
import { transportReason } from "./transport-failure.ts";

export type { DownloadError };

/**
 * Failure for a returned non-2xx response. `headers` and `nowMs` let a
 * `429`/`503` carry its parsed `Retry-After` wait on the error.
 */
export const statusError = (
  status: number,
  source: DownloadSource,
  headers: Readonly<Record<string, string>>,
  nowMs: number,
): DownloadFetchError | undefined => {
  if (status >= 200 && status < 300) return undefined;
  const retryAfterMs = retryAfterMsFor(status, headers, nowMs);
  return fetchFailure(source, {
    reason: "http-status",
    status,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  });
};

/** Convert Effect `HttpClientError` → `DownloadFetchError`, keeping cause/remediation. */
export const mapHttpClientError = (
  error: HttpClientError.HttpClientError,
  source: DownloadSource,
  redactor: Redactor,
  nowMs: number,
): DownloadFetchError => {
  const reason = error.reason;
  const cause = "cause" in reason ? reason.cause : undefined;
  // A body read that fails after a 2xx is a transport failure, not an HTTP status problem.
  const responseStatus = error.response?.status;
  const status =
    responseStatus === undefined || (responseStatus >= 200 && responseStatus < 300)
      ? undefined
      : responseStatus;
  // A status-filtering client reports the response on the error; its
  // Retry-After hint rides along the same way a returned response's does.
  const retryAfterMs = retryAfterMsFor(status, error.response?.headers, nowMs);
  const trust = Schema.is(HttpTrustError)(cause) ? cause : undefined;
  const redirect = Schema.is(RedirectError)(cause) ? cause : undefined;
  const classified =
    trust !== undefined
      ? { reason: "trust" as const }
      : redirect !== undefined
        ? { reason: "redirect" as const }
        : status !== undefined
          ? { reason: "http-status" as const }
          : transportReason(cause);
  const remediation =
    cause !== null &&
    typeof cause === "object" &&
    "remediation" in cause &&
    typeof cause.remediation === "string"
      ? cause.remediation
      : undefined;
  const redactedCause =
    redirect !== undefined
      ? new RedirectError({
          reason: redirect.reason,
          urlOrigin: redactor.redactString(redirect.urlOrigin),
          ...(redirect.targetHost === undefined
            ? {}
            : { targetHost: redactor.redactString(redirect.targetHost) }),
          message: redactor.redactString(redirect.message),
          remediation: redactor.redactString(redirect.remediation),
        })
      : cause === undefined
        ? undefined
        : redactor.redactValue(cause);
  const mapped = fetchFailure(source, {
    ...classified,
    ...(remediation === undefined ? {} : { remediation }),
    ...(status === undefined ? {} : { status }),
    // Only an http-status failure honors or names the hint; a trust or
    // redirect cause on the same response must not carry a wait.
    ...(retryAfterMs === undefined || classified.reason !== "http-status" ? {} : { retryAfterMs }),
    ...(trust === undefined ? {} : { trustCause: trust.kind, remediation: trust.remediation }),
    // Unusable trust settings stop the request before any TLS handshake, so name the setting.
    ...(trust !== undefined &&
    (trust.cause instanceof NetworkTrustResolutionError || trust.cause instanceof CaPemLoadError)
      ? { detail: trust.message }
      : {}),
    ...(redirect === undefined ? {} : { detail: redirect.message, remediation: redirect.remediation }),
    ...(classified.reason === "transport"
      ? { detail: withoutFetchVerboseHint(cause instanceof Error ? cause.message : error.message) }
      : {}),
    ...(redactedCause === undefined ? {} : { cause: redactedCause }),
  });
  return new DownloadFetchError({
    ...mapped,
    cause: mapped.cause,
    transportCode:
      mapped.transportCode === undefined ? undefined : redactor.redactString(mapped.transportCode),
    message: redactor.redactString(mapped.message),
    remediation: redactor.redactString(mapped.remediation),
  });
};

export const mapVerifiedError = (error: VerifiedStreamError, origin: string): DownloadError => {
  switch (error.reason) {
    case "checksum":
      return new DownloadChecksumError({
        message: error.message,
        urlOrigin: origin,
        expectedSha256: error.expectedSha256 ?? "",
        actualSha256: error.actualSha256 ?? "",
        ...(error.actualSizeBytes === undefined ? {} : { sizeBytes: error.actualSizeBytes }),
        remediation: "Retry the download from a trusted source; the artifact checksum did not match.",
      });
    case "size":
      return new DownloadSizeMismatchError({
        message: error.message,
        urlOrigin: origin,
        expectedSizeBytes: error.expectedSizeBytes ?? 0,
        actualSizeBytes: error.actualSizeBytes ?? 0,
        remediation: "Retry the download from a trusted source; the artifact size did not match.",
      });
    case "persist":
      return new DownloadPersistError({
        message: error.message,
        operation: "write",
        ...(error.cause === undefined ? {} : { cause: error.cause }),
        remediation:
          "Free disk space or repair the destination path and parent directory, then retry the download write.",
      });
  }
};

/** Controlled, content-free failure summary — never raw URLs, query, or causes. */
export const failureDetailForError = (error: DownloadError): string => {
  switch (error._tag) {
    case "DownloadFetchError":
      return `fetch-failed reason=${error.reason ?? "transport"}${error.status === undefined ? "" : ` status=${error.status}`}${error.retryAfterMs === undefined ? "" : ` retry-after-ms=${error.retryAfterMs}`}`;
    case "DownloadChecksumError":
      return "checksum-mismatch";
    case "DownloadSizeMismatchError":
      return "size-mismatch";
    case "DownloadPersistError":
      return `persist-failed operation=${error.operation}`;
    case "DownloadOfflineError":
      return "offline-cache-miss";
    case "DownloaderUnavailableError":
      return "downloader-unavailable";
    case "DownloadSourceForbiddenError":
      return `source-forbidden reason=${error.reason}`;
  }
};

export const isDownloadError = (value: unknown): value is DownloadError =>
  typeof value === "object" &&
  value !== null &&
  "_tag" in value &&
  typeof value._tag === "string" &&
  value._tag.startsWith("Download");
