import { expect, test } from "bun:test";
import { resolveNetworkTrustPlan } from "@lando/sdk/network-trust";
import { GlobalConfig } from "@lando/sdk/schema";
import { Result, Schema } from "effect";

test("network.redirects.allowPrivateHosts defaults to empty and threads into the plan", () => {
  // Given global config with a redirects block that omits the allowlist.
  const config = Schema.decodeUnknownSync(GlobalConfig)({ network: { redirects: {} } });
  // When resolving the trust plan.
  const plan = resolveNetworkTrustPlan({ network: config.network }, {});
  // Then the allowlist defaults to empty.
  expect(config.network?.redirects?.allowPrivateHosts).toEqual([]);
  expect(plan.redirects).toEqual({ allowPrivateHosts: [] });
});

test("network.redirects.allowPrivateHosts preserves exact configured hostnames and IP literals", () => {
  // Given exact private mirror hostnames and IP literals in global config.
  const config = Schema.decodeUnknownSync(GlobalConfig)({
    network: { redirects: { allowPrivateHosts: ["mirror.internal", "10.0.0.5", "fd00::1"] } },
  });
  // When resolving the trust plan.
  const plan = resolveNetworkTrustPlan({ network: config.network }, {});
  // Then they reach the plan unchanged.
  expect(plan.redirects).toEqual({ allowPrivateHosts: ["mirror.internal", "10.0.0.5", "fd00::1"] });
});

test.each([
  "*.internal",
  "http://mirror.internal",
  "mirror.internal:8080",
  "mirror..internal",
  "mirror.internal/path",
])("network.redirects.allowPrivateHosts rejects %s", (entry) => {
  // Given a wildcard, scheme, port, empty label, or path in the allowlist.
  const decoded = Schema.decodeUnknownResult(GlobalConfig)({
    network: { redirects: { allowPrivateHosts: [entry] } },
  });
  // Then decoding fails instead of storing a non-exact host entry.
  expect(Result.isFailure(decoded)).toBe(true);
});
