import { expect, test } from "bun:test";
import { resolveNetworkTrustPlan } from "@lando/sdk/network-trust";
import { GlobalConfig } from "@lando/sdk/schema";
import { Result, Schema } from "effect";

test("outboundRedirects.allowPrivateHosts defaults to empty and threads into the plan", () => {
  // Given global config with an outboundRedirects block that omits the allowlist.
  const config = Schema.decodeUnknownSync(GlobalConfig)({ outboundRedirects: {} });
  // When resolving the trust plan.
  const plan = resolveNetworkTrustPlan(config, {});
  // Then the allowlist defaults to empty.
  expect(config.outboundRedirects?.allowPrivateHosts).toEqual([]);
  expect(plan.redirects).toEqual({ allowPrivateHosts: [] });
});

test("outboundRedirects.allowPrivateHosts preserves exact configured hostnames and IP literals", () => {
  // Given exact private mirror hostnames and IP literals in global config.
  const config = Schema.decodeUnknownSync(GlobalConfig)({
    outboundRedirects: { allowPrivateHosts: ["mirror.internal", "10.0.0.5", "fd00::1"] },
  });
  // When resolving the trust plan.
  const plan = resolveNetworkTrustPlan(config, {});
  // Then they reach the plan unchanged.
  expect(plan.redirects).toEqual({ allowPrivateHosts: ["mirror.internal", "10.0.0.5", "fd00::1"] });
});

test.each([
  "*.internal",
  "http://mirror.internal",
  "mirror.internal:8080",
  "mirror..internal",
  "mirror.internal/path",
])("outboundRedirects.allowPrivateHosts rejects %s", (entry) => {
  // Given a wildcard, scheme, port, empty label, or path in the allowlist.
  const decoded = Schema.decodeUnknownResult(GlobalConfig)({
    outboundRedirects: { allowPrivateHosts: [entry] },
  });
  // Then decoding fails instead of storing a non-exact host entry.
  expect(Result.isFailure(decoded)).toBe(true);
});
