import { DownloadFetchError } from "@lando/sdk/errors";

import { formatRetryAfterWait } from "./downloader-retry-after.ts";
import { isTransientHttpStatus } from "./downloader-transient.ts";

export interface DownloadSource {
  readonly origin: string;
  readonly filename: string | undefined;
}

/** A proxy or network that refuses the request is not a certificate problem. */
const trustObservation = (cause: DownloadFetchError["trustCause"], code: string): string => {
  switch (cause) {
    case "proxy-authentication":
      return "the proxy requires authentication";
    case "proxy-tunnel-refused":
      return "the proxy refused the connection";
    case "blocked-endpoint":
      return "the network blocked the connection";
    case "missing-custom-ca":
    case "certificate-invalid":
    case "tls-interception":
    case undefined:
      return `TLS trust verification failed${code}`;
  }
};

export const failureObservation = (
  error: Pick<DownloadFetchError, "reason" | "transportCode" | "status" | "trustCause" | "retryAfterMs">,
  options?: { readonly includeRetryAfter?: boolean },
): string => {
  const code = error.transportCode === undefined ? "" : ` (${error.transportCode})`;
  switch (error.reason ?? "transport") {
    case "connection-reset":
      return `the connection was reset${code}`;
    case "connection-refused":
      return `the connection was refused${code}`;
    case "timeout":
      return `the download timed out${code}`;
    case "dns-temporary":
      return `DNS resolution temporarily failed${code}`;
    case "host-not-found":
      return `the host could not be resolved${code}`;
    case "network-unreachable":
      return `the network was unreachable${code}`;
    case "tls-handshake":
      return `TLS negotiation failed${code}`;
    case "trust":
      return trustObservation(error.trustCause, code);
    case "redirect":
      return "the redirect was refused";
    case "http-status":
      return error.retryAfterMs === undefined ||
        error.retryAfterMs <= 0 ||
        options?.includeRetryAfter === false
        ? `the origin returned HTTP ${error.status}`
        : `the origin returned HTTP ${error.status} and asked Lando to wait ${formatRetryAfterWait(error.retryAfterMs)}`;
    case "transport":
      return `the transport failed${code}`;
  }
};

const failureRemediation = (
  source: DownloadSource,
  error: Pick<DownloadFetchError, "reason" | "status" | "retryAfterMs">,
): string => {
  switch (error.reason ?? "transport") {
    case "connection-reset":
    case "timeout":
    case "dns-temporary":
    case "network-unreachable":
      return "Check the network, VPN, or proxy (HTTPS_PROXY or outboundProxy).";
    case "connection-refused":
    case "host-not-found":
      return `Couldn't reach ${source.origin} or the proxy; check DNS, VPN, and proxy settings (HTTPS_PROXY or outboundProxy).`;
    case "tls-handshake":
      return "A proxy or firewall may be intercepting HTTPS; set HTTPS_PROXY or outboundProxy if your network requires a proxy.";
    case "http-status":
      if (error.status === 407)
        return "The proxy requires authentication; check HTTPS_PROXY or outboundProxy credentials.";
      if (error.status === 511)
        return "The network requires authentication (HTTP 511); sign in through your network's captive portal or check proxy settings.";
      if (error.status === 404 || error.status === 410)
        return "The file isn't at that URL; check the source URL, update Lando, or report the missing file.";
      if (error.status === 401 || error.status === 403)
        return "The origin refused the download; check proxy or registry credentials.";
      if (error.retryAfterMs !== undefined && error.retryAfterMs > 0)
        return `The origin asked Lando to wait ${formatRetryAfterWait(error.retryAfterMs)} before retrying; wait at least that long, then try again.`;
      if (isTransientHttpStatus(error.status)) return "The origin is having trouble; wait a moment.";
      return `Inspect HTTP status ${error.status} from ${source.origin}; fix the origin response or request.`;
    case "redirect":
    case "trust":
    case "transport":
      return `Inspect the transport failure for ${source.origin} (DNS, TLS, proxy, or connectivity).`;
  }
};

export const fetchFailure = (
  source: DownloadSource,
  failure: Pick<
    DownloadFetchError,
    "reason" | "transportCode" | "status" | "trustCause" | "cause" | "retryAfterMs"
  > & {
    readonly detail?: string;
    readonly remediation?: string;
  },
): DownloadFetchError => {
  const { detail, remediation, ...structured } = failure;
  return new DownloadFetchError({
    ...structured,
    message: `Couldn't download${source.filename === undefined ? "" : ` ${source.filename}`} from ${source.origin}: ${detail?.replace(/[.!?]+$/u, "") ?? failureObservation(failure)}.`,
    urlOrigin: source.origin,
    remediation: remediation ?? failureRemediation(source, failure),
  });
};
