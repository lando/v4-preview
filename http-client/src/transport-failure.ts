import {
  type DownloadFetchError,
  HttpTimeoutError,
  HttpTrustError,
  type HttpTrustErrorKind,
  RedirectError,
} from "@lando/sdk/errors";
import { Schema } from "effect";

/** Transport categories a caller can act on; `http-status` is a response, not a transport failure. */
export type TransportFailureReason = Exclude<NonNullable<DownloadFetchError["reason"]>, "http-status">;

export interface TransportFailure {
  readonly reason: TransportFailureReason;
  readonly transportCode?: string;
  readonly trustKind?: HttpTrustErrorKind;
}

/** Classify a raw transport cause by its errno. Uncoded causes stay `transport`. */
export const transportReason = (
  cause: unknown,
): {
  readonly reason: Exclude<TransportFailureReason, "trust" | "redirect">;
  readonly transportCode: string | undefined;
} => {
  if (Schema.is(HttpTimeoutError)(cause)) return { reason: "timeout", transportCode: undefined };
  const code =
    cause instanceof Error && "code" in cause && typeof cause.code === "string" ? cause.code : undefined;
  switch (code) {
    case "ECONNRESET":
    case "EPIPE":
    case "ECONNABORTED":
      return { reason: "connection-reset", transportCode: code };
    case "ECONNREFUSED":
      return { reason: "connection-refused", transportCode: code };
    case "ETIMEDOUT":
      return { reason: "timeout", transportCode: code };
    case "EAI_AGAIN":
      return { reason: "dns-temporary", transportCode: code };
    case "ENOTFOUND":
      return { reason: "host-not-found", transportCode: code };
    case "ENETUNREACH":
    case "EHOSTUNREACH":
    case "ENETDOWN":
      return { reason: "network-unreachable", transportCode: code };
    case "EPROTO":
      return { reason: "tls-handshake", transportCode: code };
    default:
      return {
        reason: cause instanceof Error && cause.name === "TimeoutError" ? "timeout" : "transport",
        transportCode: code,
      };
  }
};

/** Classify a transport cause, keeping a trust failure's kind during flattening. */
export const transportFailure = (cause: unknown): TransportFailure => {
  if (Schema.is(HttpTrustError)(cause)) return { reason: "trust", trustKind: cause.kind };
  if (Schema.is(RedirectError)(cause)) return { reason: "redirect" };
  const { reason, transportCode } = transportReason(cause);
  return {
    reason,
    ...(transportCode === undefined ? {} : { transportCode }),
  };
};

/**
 * The remedy for a classified trust failure. One definition for the HTTP client's own
 * `HttpTrustError` and for consumers that only carry the kind, such as the URL scanner.
 */
export const trustRemediation = (kind: HttpTrustErrorKind): string => {
  switch (kind) {
    case "missing-custom-ca":
      return "Supply the issuer CA through network.ca.certs or LANDO_NETWORK_CA_CERTS.";
    case "certificate-invalid":
      return "The server certificate failed verification (expired, not yet valid, wrong host, or revoked); adding a CA does not fix it. Check the host clock, whether a captive portal or proxy is rewriting TLS, or the server's certificate.";
    case "tls-interception":
      return "A proxy or security tool is intercepting TLS. Trust its root through network.ca.certs or LANDO_NETWORK_CA_CERTS, or stop intercepting this host.";
    case "proxy-authentication":
      return "The outbound proxy requires authentication. Update network.proxy or HTTP_PROXY/HTTPS_PROXY with valid credentials.";
    case "proxy-tunnel-refused":
      return "The outbound proxy refused the connection. Check proxy credentials, or add the host to network.proxy.noProxy / NO_PROXY.";
    case "blocked-endpoint":
      return "The network path to this endpoint is blocked. Allow it through your proxy or firewall, or add the host to network.proxy.noProxy / NO_PROXY.";
  }
};
