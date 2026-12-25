import { expect, test } from "bun:test";
import { HttpTimeoutError, HttpTrustError, type HttpTrustErrorKind, RedirectError } from "@lando/sdk/errors";
import { transportFailure, transportReason, trustRemediation } from "../src/transport-failure.ts";

const errno = (code: string): Error => Object.assign(new Error(`connect ${code}`), { code });

const trust = (kind: HttpTrustErrorKind): HttpTrustError =>
  new HttpTrustError({
    message: `trust verification failed: ${kind}`,
    urlOrigin: "https://artifacts.test",
    kind,
    remediation: "Trust the served certificate.",
  });

test.each([
  ["ECONNRESET", "connection-reset"],
  ["EPIPE", "connection-reset"],
  ["ECONNABORTED", "connection-reset"],
  ["ECONNREFUSED", "connection-refused"],
  ["ETIMEDOUT", "timeout"],
  ["EAI_AGAIN", "dns-temporary"],
  ["ENOTFOUND", "host-not-found"],
  ["ENETUNREACH", "network-unreachable"],
  ["EHOSTUNREACH", "network-unreachable"],
  ["ENETDOWN", "network-unreachable"],
  ["EPROTO", "tls-handshake"],
  ["UNKNOWN", "transport"],
] as const)("classifies %s as %s", (code, reason) => {
  // Given an errno-bearing transport failure.
  const cause = errno(code);
  // When / Then the downloader and scanner share one classification.
  expect(transportReason(cause)).toEqual({ reason, transportCode: code });
  expect(transportFailure(cause)).toEqual({ reason, transportCode: code });
});

test.each([
  "proxy-authentication",
  "proxy-tunnel-refused",
  "tls-interception",
  "missing-custom-ca",
  "certificate-invalid",
  "blocked-endpoint",
] as const)("keeps the trust kind of a %s failure", (kind) => {
  // Given a classified trust failure.
  const cause = trust(kind);
  // When / Then it stays a trust failure instead of a generic transport one.
  expect(transportFailure(cause)).toEqual({ reason: "trust", trustKind: kind });
});

test("classifies a RedirectError cause as the redirect reason", () => {
  // Given a structured redirect refusal from the HTTP client.
  const cause = new RedirectError({
    message: "remote redirect to private address forbidden",
    urlOrigin: "https://origin.test",
    reason: "private",
    targetHost: "mirror.internal",
    remediation: "Set network.redirects.allowPrivateHosts.",
  });
  // When / Then it keeps its own category instead of becoming an unclassified transport failure.
  expect(transportFailure(cause)).toEqual({ reason: "redirect" });
});

test("classifies an uncoded cause as an unclassified transport failure", () => {
  // Given failures with no errno to read.
  // When / Then nothing is invented.
  expect(transportFailure("connection refused")).toEqual({ reason: "transport" });
  expect(transportFailure(undefined)).toEqual({ reason: "transport" });
});

test.each([
  "proxy-authentication",
  "proxy-tunnel-refused",
  "tls-interception",
  "missing-custom-ca",
  "certificate-invalid",
  "blocked-endpoint",
] as const)("names a remedy for %s", (kind) => {
  // Given a classified trust failure kind.
  // When / Then the shared remedy is usable text that does not send every kind to a CA.
  const remedy = trustRemediation(kind);
  expect(remedy.trim().length).toBeGreaterThan(0);
  if (kind === "missing-custom-ca") expect(remedy).toContain("network.ca.certs");
  if (kind === "certificate-invalid") expect(remedy).not.toContain("network.ca.certs");
  if (kind === "blocked-endpoint") {
    expect(remedy).toContain("blocked");
    expect(remedy).not.toContain("refused the request");
  }
});

test("classifies an HttpTimeoutError cause as the timeout reason", () => {
  const cause = new HttpTimeoutError({
    message: "Request to https://stall.test timed out.",
    urlOrigin: "https://stall.test",
    phase: "headers",
    timeoutMs: 30_000,
    remediation: "Check that https://stall.test is reachable, then retry.",
  });
  expect(transportReason(cause)).toEqual({ reason: "timeout", transportCode: undefined });
  expect(transportFailure(cause)).toEqual({ reason: "timeout" });
});
