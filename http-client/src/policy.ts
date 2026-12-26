import { HttpTimeoutError } from "@lando/sdk/errors";
import type { HttpRequestTimeoutShape } from "@lando/sdk/services";
import { Context } from "effect";

/**
 * Lando egress policy, scoped to the requesting fiber rather than the client
 * layer. The stall-deadline fields come from `HttpRequestTimeoutShape`;
 * callers with their own deadlines (downloader, git transport, URL scanner)
 * set them `false` so their deadline is the one that fires.
 */
export interface RequestPolicyShape extends HttpRequestTimeoutShape {
  readonly callerId?: string;
  readonly onBehalfOf?: string;
  readonly redactionTokens?: readonly string[];
  readonly allowFileSource?: boolean;
  readonly offline?: boolean;
  readonly redirect?: "follow" | "manual" | "error";
  /** The request's host is this computer, so its origin never goes through a proxy; a redirect elsewhere may. */
  readonly direct?: boolean;
  readonly connectionTarget?: {
    readonly address: string;
    readonly origin: string;
  };
}

export const RequestPolicy = Context.Reference<RequestPolicyShape>("@lando/http-client/RequestPolicy", {
  defaultValue: () => ({}),
});

/** Default stall deadline for response headers on a plain request. */
export const DEFAULT_HEADERS_TIMEOUT_MS = 30_000;
/** Default stall deadline without body data; matches the downloader idle budget. */
export const DEFAULT_BODY_IDLE_TIMEOUT_MS = 60_000;

export interface ResolvedRequestTimeouts {
  readonly headersTimeoutMs: number | undefined;
  readonly bodyIdleTimeoutMs: number | undefined;
}

const deadline = (value: number | false | undefined, fallback: number): number | undefined => {
  if (value === false) return undefined;
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
};

/**
 * Resolve one request's stall deadlines. An explicit internal policy value
 * wins over the plugin-facing `HttpRequestTimeout` reference. `false` is the
 * only unbounded spelling: a non-positive or non-finite value is a caller bug
 * and falls back to the default deadline instead of disabling it.
 */
export const resolveRequestTimeouts = (
  policy: RequestPolicyShape,
  requested: HttpRequestTimeoutShape,
): ResolvedRequestTimeouts => ({
  headersTimeoutMs: deadline(
    policy.headersTimeoutMs ?? requested.headersTimeoutMs,
    DEFAULT_HEADERS_TIMEOUT_MS,
  ),
  bodyIdleTimeoutMs: deadline(
    policy.bodyIdleTimeoutMs ?? requested.bodyIdleTimeoutMs,
    DEFAULT_BODY_IDLE_TIMEOUT_MS,
  ),
});

/**
 * The stall failure for one fired deadline. `urlOrigin` must already be
 * scheme+host only (and redacted), so no credential or query can leak. A
 * buffered body read gets total-read wording: its deadline bounds the whole
 * read, so data may have been flowing when it fired.
 */
export const httpTimeoutError = (input: {
  readonly urlOrigin: string;
  readonly phase: "headers" | "body";
  readonly timeoutMs: number;
  readonly buffered?: boolean;
}): HttpTimeoutError => {
  const budget = input.timeoutMs >= 1000 ? `${input.timeoutMs / 1000} seconds` : `${input.timeoutMs} ms`;
  const waited =
    input.phase === "headers"
      ? `no response headers arrived within ${budget}, including sending the request`
      : input.buffered === true
        ? `the response body did not finish within ${budget}`
        : `the server sent no body data for ${budget}`;
  return new HttpTimeoutError({
    message: `Request to ${input.urlOrigin} timed out: ${waited}.`,
    urlOrigin: input.urlOrigin,
    phase: input.phase,
    timeoutMs: input.timeoutMs,
    remediation: `Check that ${input.urlOrigin} is reachable and responding, including any redirect target or proxy in the path, then retry.`,
  });
};
