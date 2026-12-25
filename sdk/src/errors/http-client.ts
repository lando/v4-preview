import { Schema } from "effect";

/**
 * Network-trust failure kinds. `missing-custom-ca` is an issuer/chain
 * verification failure a custom CA can fix; `certificate-invalid` is a
 * validity, identity, or signature failure (expired, wrong host, revoked)
 * that adding a CA does not fix.
 */
export const HttpTrustErrorKind = Schema.Literals([
  "proxy-authentication",
  "proxy-tunnel-refused",
  "tls-interception",
  "missing-custom-ca",
  "certificate-invalid",
  "blocked-endpoint",
]);
export type HttpTrustErrorKind = typeof HttpTrustErrorKind.Type;

/**
 * Network-trust failure used as an Effect HTTP transport cause (for example
 * TLS/CA/proxy rejection). Kept after the SDK-owned HttpClient contract was
 * replaced by Effect's `effect/http` `HttpClient`.
 */
export class HttpTrustError extends Schema.TaggedError<HttpTrustError>()("HttpTrustError", {
  message: Schema.String,
  urlOrigin: Schema.String,
  kind: HttpTrustErrorKind,
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  cause: Schema.optional(Schema.Unknown),
}) {}

/**
 * Why the HTTP client refused a redirect hop. `loopback`, `link-local`, and
 * `private` come from network-locality checks; the rest come from redirect
 * policy and URL validation.
 */
export const RedirectErrorReason = Schema.Literals([
  "loopback",
  "link-local",
  "private",
  "downgrade",
  "credentials",
  "malformed",
  "policy",
  "too-many",
]);
export type RedirectErrorReason = typeof RedirectErrorReason.Type;

/**
 * Redirect refusal used as an Effect HTTP transport cause. `targetHost` is the
 * redirect target's hostname only, never its path, query, or userinfo.
 */
export class RedirectError extends Schema.TaggedError<RedirectError>()("RedirectError", {
  message: Schema.String,
  urlOrigin: Schema.String,
  reason: RedirectErrorReason,
  targetHost: Schema.optional(Schema.String),
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
}) {}

/** Which stall deadline fired: waiting for response headers, or for body data. */
export const HttpTimeoutPhase = Schema.Literals(["headers", "body"]);
export type HttpTimeoutPhase = typeof HttpTimeoutPhase.Type;

/**
 * Stall deadline exceeded, carried as the transport cause inside the standard
 * `HttpClientError`. `urlOrigin` is scheme+host only, never path, query, or
 * userinfo, and the remediation names that origin.
 */
export class HttpTimeoutError extends Schema.TaggedError<HttpTimeoutError>()("HttpTimeoutError", {
  message: Schema.String,
  urlOrigin: Schema.String,
  phase: HttpTimeoutPhase,
  timeoutMs: Schema.Number,
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
}) {}
