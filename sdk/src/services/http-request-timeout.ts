import { Context } from "effect";

/**
 * Stall deadlines for one outbound HTTP request, in milliseconds. Each field
 * is a positive number of milliseconds, or `false` for no deadline (a
 * server-sent-events or long-poll endpoint that legitimately stays quiet).
 * `false` is the only unbounded spelling: a non-positive or non-finite value
 * falls back to the client default instead of disabling the deadline.
 * Omitted fields keep the client defaults: 30 seconds for response headers
 * (including sending the request and every redirect hop), 60 seconds without
 * body data once reading the body starts. Buffered reads (`text`, `json`, …)
 * get the body value as a bound on the complete read.
 */
export interface HttpRequestTimeoutShape {
  readonly headersTimeoutMs?: number | false;
  readonly bodyIdleTimeoutMs?: number | false;
}

/**
 * Fiber-scoped stall deadlines the host `HttpClient` applies to requests made
 * under it. The deadlines are captured when the request is made, so provide
 * this around the request itself; it also covers reading that response's
 * body, and providing it only around the body read does nothing. For example,
 * `Effect.provideService(HttpRequestTimeout, { bodyIdleTimeoutMs: false })`
 * around a long-lived event stream. Internal Lando request policy, when it
 * sets a deadline explicitly, takes precedence over this reference.
 */
export const HttpRequestTimeout = Context.Reference<HttpRequestTimeoutShape>(
  "@lando/sdk/HttpRequestTimeout",
  { defaultValue: () => ({}) },
);
