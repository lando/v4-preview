import type { DownloadFetchError } from "@lando/sdk/errors";

/** Transient HTTP statuses worth retrying: request timeout, rate limit, and server faults except permanent 5xx codes. */
export const isTransientHttpStatus = (status: number | undefined): boolean =>
  status !== undefined &&
  (status === 408 || status === 429 || (status >= 500 && status !== 501 && status !== 505 && status !== 511));

export const isTransientDownloadFailure = (error: Pick<DownloadFetchError, "reason" | "status">): boolean => {
  switch (error.reason ?? "transport") {
    case "connection-reset":
    case "connection-refused":
    case "timeout":
    case "dns-temporary":
    case "network-unreachable":
      return true;
    case "http-status":
      return isTransientHttpStatus(error.status);
    case "host-not-found":
    case "tls-handshake":
    case "trust":
    case "redirect":
    case "transport":
      return false;
  }
};
