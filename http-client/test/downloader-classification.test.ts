import { expect, test } from "bun:test";
import { DownloadFetchError, HttpTrustError, RedirectError } from "@lando/sdk/errors";
import { Cause, Effect, Exit, Schema } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { makeDownloaderService } from "../src/downloader-service.ts";
import { isTransientDownloadFailure } from "../src/downloader-transient.ts";
import { trustFailure } from "../src/trust-failure.ts";

const url = "https://artifacts.test/file.bin";
const cases = [
  ["ECONNRESET", "connection-reset", true],
  ["EPIPE", "connection-reset", true],
  ["ECONNABORTED", "connection-reset", true],
  ["ECONNREFUSED", "connection-refused", true],
  ["ETIMEDOUT", "timeout", true],
  ["EAI_AGAIN", "dns-temporary", true],
  ["ENOTFOUND", "host-not-found", false],
  ["ENETUNREACH", "network-unreachable", true],
  ["EHOSTUNREACH", "network-unreachable", true],
  ["ENETDOWN", "network-unreachable", true],
  ["EPROTO", "tls-handshake", false],
  ["UNKNOWN", "transport", false],
] as const;

/** Web `Response` rejects nonstandard statuses such as GitHub's 618 that real servers can return. */
const responseWithStatus = (status: number): Response => {
  const response = new Response("failure", { status: status >= 200 && status <= 599 ? status : 500 });
  if (response.status !== status) Object.defineProperty(response, "status", { value: status });
  return response;
};

const fetchFailureFrom = async (
  client: HttpClient.HttpClient,
  redactionTokens?: ReadonlyArray<string>,
): Promise<DownloadFetchError> => {
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      makeDownloaderService(client).download({
        url,
        destination: { kind: "memory" },
        ...(redactionTokens === undefined ? {} : { redactionTokens }),
      }),
    ),
  );
  if (Exit.isSuccess(exit)) throw new Error("expected the download to fail");
  const failure = Cause.squash(exit.cause);
  if (!(failure instanceof DownloadFetchError)) throw failure;
  return failure;
};

for (const boundary of ["TransportError", "DecodeError"] as const) {
  test.each(cases)(`${boundary}: %s is observed as %s`, async (code, reason, transient) => {
    const original = Object.assign(new TypeError("raw transport message"), { code });
    const client = HttpClient.make((request) => {
      const response = HttpClientResponse.fromWeb(request, new Response());
      return Effect.fail(
        new HttpClientError.HttpClientError({
          reason:
            boundary === "TransportError"
              ? new HttpClientError.TransportError({ request, cause: original })
              : new HttpClientError.DecodeError({ request, response, cause: original }),
        }),
      );
    });
    const failure = await fetchFailureFrom(client);
    expect(failure).toMatchObject({ reason, transportCode: code, attempts: 1, status: undefined });
    expect(isTransientDownloadFailure(failure)).toBe(transient);
    expect(failure.remediation).not.toContain("lando setup");
    expect(failure.remediation).not.toContain("run the command again");
    if (reason !== "transport") expect(failure.message).not.toContain(original.message);
  });
}

test.each([
  [408, true],
  [429, true],
  [500, true],
  [502, true],
  [503, true],
  [504, true],
  [507, true],
  [520, true],
  [618, true],
  [400, false],
  [401, false],
  [403, false],
  [404, false],
  [407, false],
  [410, false],
  [501, false],
  [505, false],
  [511, false],
] as const)(
  "HTTP %d keeps its status and remediation category (transient: %p)",
  async (status, transient) => {
    const client = HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, responseWithStatus(status))),
    );
    const failure = await fetchFailureFrom(client);
    expect(failure).toMatchObject({ reason: "http-status", status, attempts: 1 });
    expect(failure.remediation).not.toContain("run the command again");
    expect(isTransientDownloadFailure(failure)).toBe(transient);
    if (transient) expect(failure.remediation).toContain("wait a moment");
    else expect(failure.remediation).not.toContain("wait a moment");
    if (status === 407) expect(failure.remediation).toContain("proxy requires authentication");
    if (status === 404 || status === 410) expect(failure.remediation).toContain("file isn't at that URL");
    if (status === 511) {
      expect(failure.remediation).toContain("HTTP 511");
      expect(failure.remediation).toContain("captive portal");
    }
  },
);

test("maps a redirect refusal to reason redirect and preserves its message and remediation", async () => {
  // Given an HTTP client transport failure carrying a structured RedirectError.
  const redirect = new RedirectError({
    message: "remote redirect to private address forbidden",
    urlOrigin: "https://remote.test",
    reason: "private",
    targetHost: "mirror-secret.internal",
    remediation:
      "If the private mirror is trusted, add its exact hostname to outboundRedirects.allowPrivateHosts; otherwise redirect to a public endpoint.",
  });
  const client = HttpClient.make((request) =>
    Effect.fail(
      new HttpClientError.HttpClientError({
        reason: new HttpClientError.TransportError({ request, cause: redirect }),
      }),
    ),
  );
  // When the downloader maps the failure with a redaction token matching the target host.
  const failure = await fetchFailureFrom(client, ["mirror-secret"]);
  // Then it records the redirect reason without retrying and keeps the redirect's own guidance.
  expect(failure).toMatchObject({
    reason: "redirect",
    attempts: 1,
    urlOrigin: "https://artifacts.test",
    status: undefined,
  });
  expect(failure.message).toContain("remote redirect to private address forbidden");
  expect(failure.remediation).toContain("outboundRedirects.allowPrivateHosts");
  expect(isTransientDownloadFailure(failure)).toBe(false);
  // Then the typed RedirectError survives as the cause with its redacted hostname intact.
  expect(Schema.is(RedirectError)(failure.cause)).toBe(true);
  if (!Schema.is(RedirectError)(failure.cause)) throw new Error("expected RedirectError cause");
  expect(failure.cause).toMatchObject({
    reason: "private",
    urlOrigin: "https://remote.test",
    targetHost: "[redacted].internal",
    message: "remote redirect to private address forbidden",
  });
  expect(failure.cause.remediation).toContain("outboundRedirects.allowPrivateHosts");
});

test("a CONNECT 407 is proxy-authentication rather than a tunnel refusal", () => {
  const cause = Object.assign(new Error("Proxy authentication required"), {
    code: "ERR_PROXY_TUNNEL",
    status: 407,
  });
  const failure = trustFailure(new URL(url), cause, (value) => value);
  expect(failure).toBeInstanceOf(HttpTrustError);
  expect(failure).toMatchObject({ kind: "proxy-authentication", cause });
});

test("an omitted reason from a contributed Downloader is treated as transport", () => {
  expect(
    isTransientDownloadFailure(
      new DownloadFetchError({
        message: "unknown",
        urlOrigin: "https://artifacts.test",
        remediation: "Inspect transport.",
      }),
    ),
  ).toBe(false);
});
