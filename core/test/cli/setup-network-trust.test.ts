import { expect, test } from "bun:test";
import { RedirectError, type RedirectErrorReason } from "@lando/sdk/errors";
import { GlobalConfig } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import {
  classifySetupNetworkFailure,
  networkTrustFromResolved,
  resolveSetupNetworkTrust,
} from "../../src/cli/commands/setup-network-trust.ts";

const request = HttpClientRequest.get("https://github.com/");

const wrapped = (redirect: RedirectError): HttpClientError.HttpClientError =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.TransportError({ request, cause: redirect }),
  });

test.each([
  {
    reason: "private",
    targetHost: "mirror.internal",
    message: "remote redirect to private address forbidden",
    remediation:
      "If the private mirror is trusted, add its exact hostname to outboundRedirects.allowPrivateHosts; otherwise redirect to a public endpoint.",
  },
  {
    reason: "loopback",
    targetHost: "127.0.0.1",
    message: "remote redirect to loopback forbidden",
    remediation: "Request the local endpoint directly rather than following a remote Location to loopback.",
  },
  {
    reason: "downgrade",
    targetHost: "remote.test",
    message: "redirect from https to plain http forbidden",
    remediation:
      "Fix the origin so it redirects to an https:// location, or request the final https:// URL directly.",
  },
] as const satisfies ReadonlyArray<{
  readonly reason: RedirectErrorReason;
  readonly targetHost: string;
  readonly message: string;
  readonly remediation: string;
}>)(
  "preserves a $reason redirect refusal's message and remediation",
  ({ reason, targetHost, message, remediation }) => {
    // Given: the setup probe sees a transport failure carrying a RedirectError.
    const redirect = new RedirectError({
      message,
      urlOrigin: "https://github.com",
      reason,
      targetHost,
      remediation,
    });
    const failure = wrapped(redirect);

    // When: setup classifies the probe failure.
    const error = classifySetupNetworkFailure(failure);

    // Then: the refusal stays a blocked endpoint and keeps its own actionable guidance.
    expect(error.kind).toBe("blocked-endpoint");
    expect(error.message).toContain(message);
    expect(error.remediation).toBe(remediation);
    expect(error.remediation).not.toContain("Allow GitHub release downloads");
    expect(error.cause).toBe(failure);
  },
);

test("preserves a bare RedirectError cause without HTTP wrapping", () => {
  // Given: a RedirectError passed directly as the probe cause.
  const redirect = new RedirectError({
    message: "remote redirect to private address forbidden",
    urlOrigin: "https://github.com",
    reason: "private",
    targetHost: "mirror.internal",
    remediation: "Add the mirror host to outboundRedirects.allowPrivateHosts.",
  });

  // When / Then: classification keeps the redirect's remedy and the original cause.
  const error = classifySetupNetworkFailure(redirect);
  expect(error.remediation).toBe(redirect.remediation);
  expect(error.cause).toBe(redirect);
});

test("threads outboundRedirects.allowPrivateHosts through setup trust resolution", async () => {
  // Given: global config permitting exact private redirect hosts.
  const config = Schema.decodeUnknownSync(GlobalConfig)({
    outboundRedirects: { allowPrivateHosts: ["mirror.internal", "10.0.0.5"] },
  });

  // When: setup resolves its network trust.
  const resolved = await Effect.runPromise(resolveSetupNetworkTrust(config, {}));

  // Then: the allowlist reaches both the resolved setup trust and the client trust.
  expect(resolved.outboundRedirects).toEqual({ allowPrivateHosts: ["mirror.internal", "10.0.0.5"] });
  expect(networkTrustFromResolved(resolved).redirects).toEqual({
    allowPrivateHosts: ["mirror.internal", "10.0.0.5"],
  });
});

test("omits redirects from setup trust when no private redirect hosts are configured", async () => {
  // Given: global config with no outboundRedirects allowlist.
  const config = Schema.decodeUnknownSync(GlobalConfig)({});

  // When: setup resolves its network trust.
  const resolved = await Effect.runPromise(resolveSetupNetworkTrust(config, {}));

  // Then: no empty redirect policy is carried onto either trust object.
  expect(resolved.outboundRedirects).toBeUndefined();
  expect(networkTrustFromResolved(resolved).redirects).toBeUndefined();
});
