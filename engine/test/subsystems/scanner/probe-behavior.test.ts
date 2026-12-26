import { describe, expect, test } from "bun:test";
import { HttpTrustError, type HttpTrustErrorKind } from "@lando/sdk/errors";
import { PortNumber, ServiceName } from "@lando/sdk/schema";
import { runScannerContract } from "@lando/sdk/test";
import { Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";

import { makeUrlScanner } from "../../../src/subsystems/scanner/live.ts";
import * as scanModule from "../../../src/subsystems/scanner/scan-target.ts";
import { plan, web as servicePlan } from "../../operations/start-progress-topology-support.ts";
import {
  appId,
  drive,
  driveExit,
  failureOf,
  httpFailure,
  httpSleep,
  httpStatus,
  marker,
  publishedEndpoint,
  requestSequence,
  runExitUnderClock,
  secret,
  successOf,
  urlsOf,
  withFakeRedaction,
} from "./support.ts";

const web = ServiceName.make("web");
const webUrls = { urls: urlsOf([publishedEndpoint(web, "http", 8080)]) };

const errno = (code: string): Error => Object.assign(new Error(`connect ${code} 127.0.0.1:8080`), { code });
const trustError = (kind: HttpTrustErrorKind): HttpTrustError =>
  new HttpTrustError({
    message: `trust verification failed: ${kind}`,
    urlOrigin: "http://localhost:8080",
    kind,
    remediation: "Trust the served certificate.",
  });

describe("makeUrlScanner probe behavior", () => {
  test("overall deadline stops retrying before maxAttempts", async () => {
    // Given a retry delay that crosses the overall deadline.
    const http = requestSequence([httpStatus(502)]);
    const scanner = makeUrlScanner({ http: http.http }, { retry: 5, delaySeconds: 1, deadlineMs: 1500 });
    // When the virtual clock advances beyond all possible attempts.
    const timed = await runExitUnderClock(scanner.scan(appId, webUrls), "10 seconds");
    // Then the deadline stops retrying and the last completed response is retained.
    expect(http.requests).toHaveLength(2);
    expect(timed.elapsedMs).toBe(1500);
    expect(successOf(timed.exit).endpoints[0]).toMatchObject({
      verdict: "service-error",
      statusCode: 502,
      detail: "HTTP 502",
    });
  });

  test.each([
    [0, 1],
    [3, 4],
  ])("scanConfigFromPlan maps retries %d to %d attempts", (retries, attempts) => {
    // Given resolved settings distinct from every overridden base field.
    const scan = { enabled: false, path: "/ready", okCodes: [418], retries, timeoutMs: 1234 };
    // When the plan is mapped onto the base configuration.
    const config = scanModule.scanConfigFromPlan(scan, scanModule.defaultUrlScanConfig);
    // Then retries become total attempts and unrelated tuning survives.
    expect(config).toEqual({
      ...scanModule.defaultUrlScanConfig,
      enabled: false,
      okCodes: [418],
      retry: attempts,
      deadlineMs: 1234,
    });
  });

  test("per-attempt timeout is capped by a smaller overall deadline", async () => {
    // Given an HTTP response slower than the overall budget.
    const http = requestSequence([httpSleep("30 seconds", 200)]);
    const scanner = makeUrlScanner({ http: http.http }, { retry: 1, timeoutSeconds: 5, deadlineMs: 250 });
    // When scanning under a virtual clock.
    const timed = await runExitUnderClock(scanner.scan(appId, webUrls), "10 seconds");
    // Then neither the request budget nor completion exceeds the deadline.
    expect(timed.elapsedMs).toBe(250);
    expect(successOf(timed.exit).endpoints[0]?.outcome).toBe("red");
  });

  test("green on the third attempt after two fixed delays", async () => {
    const http = requestSequence([httpStatus(502), httpFailure("connection refused"), httpStatus(200)]);
    const scanner = makeUrlScanner({ http: http.http }, { retry: 3, delaySeconds: 10, deadlineMs: 30000 });

    const timed = await runExitUnderClock(scanner.scan(appId, webUrls), "20 seconds");
    const result = successOf(timed.exit);

    expect(timed.elapsedMs).toBe(20_000);
    expect(http.requests).toHaveLength(3);
    expect(result.endpoints[0]).toEqual({
      service: web,
      url: "http://localhost:8080/",
      reachable: true,
      statusCode: 200,
      outcome: "green",
      verdict: "ready",
    });
  });

  test("fixed backoff waits only between attempts", async () => {
    const http = requestSequence([httpFailure("connection refused")]);
    const scanner = makeUrlScanner({ http: http.http }, { retry: 3, delaySeconds: 10, deadlineMs: 30000 });

    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(scanner.scan(appId, webUrls));
        yield* TestClock.adjust("19 seconds");
        const early = fiber.pollUnsafe();
        expect(early).toBeUndefined();
        yield* TestClock.adjust("1 second");
        const result = yield* Fiber.join(fiber);
        expect(result.endpoints[0]?.outcome).toBe("red");
        expect(result.endpoints[0]?.reachable).toBe(false);
        expect(http.requests).toHaveLength(3);
      }).pipe(Effect.provide(TestClock.layer())),
    );
  });

  test("per-attempt timeout resolves red with a timeout detail", async () => {
    const http = requestSequence([httpSleep("30 seconds", 200)]);
    const scanner = makeUrlScanner({ http: http.http }, { retry: 2, delaySeconds: 10, timeoutSeconds: 5 });

    const timed = await runExitUnderClock(scanner.scan(appId, webUrls), "20 seconds");
    const result = successOf(timed.exit);

    expect(timed.elapsedMs).toBe(20_000);
    expect(http.requests).toHaveLength(2);
    expect(result.endpoints[0]).toEqual({
      service: web,
      url: "http://localhost:8080/",
      reachable: false,
      outcome: "red",
      verdict: "lando-error",
      cause: "timeout",
      detail: "deadline exceeded after 20000ms",
    });
  });

  test("responses outside 2xx and okCodes classify yellow with statusCode detail", async () => {
    const http = requestSequence([httpStatus(500)]);
    const scanner = makeUrlScanner({ http: http.http }, { retry: 1 });

    const result = await drive(scanner.scan(appId, webUrls));

    expect(result.endpoints[0]).toEqual({
      service: web,
      url: "http://localhost:8080/",
      reachable: true,
      statusCode: 500,
      outcome: "yellow",
      verdict: "app-error",
      detail: "HTTP 500",
    });
  });

  test.each([
    ["https://localhost:8443/", "/admin/", [], "ready"],
    ["https://localhost:8443/", "https://localhost:8443/admin/", [], "ready"],
    ["http://localhost:8080/", "https://localhost:8443/admin/", [], "ready"],
    ["http://localhost:8080/", "https://localhost/admin/", [], "app-error"],
    ["http://localhost:8080/", "http://localhost:8443/admin/", [], "app-error"],
    ["https://localhost:8443/", "http://localhost:8443/admin/", [], "app-error"],
    ["https://localhost:8443/", "http://localhost:8080/admin/", [], "app-error"],
    ["http://localhost:8080/", "https://other.test/admin/", [], "app-error"],
    ["https://localhost:8443/", "//production.example/admin/", [], "app-error"],
    ["https://localhost:8443/", "https://[", [], "app-error"],
    ["https://localhost:8443/", undefined, [], "app-error"],
    ["https://localhost:8443/", "https://production.example/admin/", [302], "ready"],
  ] as const)(
    "classifies a redirect from %s to %s with okCodes %j as %s without following",
    async (url, location, okCodes, verdict) => {
      const http = requestSequence([httpStatus(302, location === undefined ? {} : { location })]);
      const scanner = makeUrlScanner({ http: http.http }, { okCodes });
      const options = {
        urls: [{ service: web, url }],
        publishedOrigins: ["http://localhost:8080", "https://localhost:8443", "https://other.test"],
      };
      const result = await drive(scanner.scan(appId, options));
      expect(result.endpoints[0]).toMatchObject({ statusCode: 302, verdict });
      expect(http.requests).toEqual([
        { url, method: "GET", redirect: "manual", callerId: "url-scanner", direct: true },
      ]);
    },
  );

  test("reports the redacted full destination of an HTTP upgrade", async () => {
    const http = requestSequence([
      httpStatus(302, { location: "https://localhost:8443/admin/?token=query-secret&view=full#section" }),
    ]);
    const scanner = makeUrlScanner({ http: http.http });
    const options = { ...webUrls, publishedOrigins: ["https://localhost:8443"] };

    const result = await drive(scanner.scan(appId, options));

    expect(result.endpoints[0]).toMatchObject({
      verdict: "ready",
      detail: "302 → https://localhost:8443/admin/?token=[redacted]&view=full#section",
    });
  });

  test.each(["/admin/", "//user:credential@production.example/admin/"])(
    "redacts Location %s in attempts and results",
    async (target) => {
      const http = requestSequence([httpStatus(302, { location: `${target}?token=query-secret` })]);
      const scanner = makeUrlScanner({ http: http.http });
      const attempts: string[] = [];
      const result = await drive(
        scanner.scan(appId, {
          urls: [{ service: web, url: "https://localhost:8443/" }],
          onAttempt: (attempt) =>
            Effect.sync(() => {
              attempts.push(attempt.detail ?? "");
            }),
        }),
      );
      expect(attempts).toEqual([expect.stringContaining("/admin/")]);
      expect(result.endpoints[0]?.detail).toBe(attempts[0]);
      expect(JSON.stringify([result, attempts])).not.toMatch(/credential|query-secret/u);
    },
  );

  test.each([
    [true, 502, undefined, 8080, [], "expected", 1],
    [true, 504, "upstream-unreachable", 8080, [], "expected", 1],
    [true, 502, undefined, 8080, [502], "ready", 1],
    [true, 404, "no-route", 8080, [], "lando-error", 3],
    [true, 404, "no-route", 8080, [404], "lando-error", 3],
    [true, 504, "upstream-unreachable", 8080, [504], "expected", 1],
    [false, 502, undefined, 8080, [], "service-error", 3],
    [true, 502, undefined, 9000, [], "service-error", 3],
    [false, 504, "upstream-unreachable", 8080, [], "lando-error", 3],
  ] as const)(
    "classifies keepAlive %p, HTTP %p, marker %p, listener %p, okCodes %j as %p",
    async (keepAlive, status, routerMarker, port, okCodes, verdict, count) => {
      const http = requestSequence([
        httpStatus(status, routerMarker === undefined ? {} : { "x-lando-router": routerMarker }),
      ]);
      const service = {
        ...servicePlan,
        listenerAuthority: {
          owner: "application",
          port: PortNumber.make(8080),
          daemon: "Node.js",
          variables: ["PORT"],
          ...(keepAlive ? { keepAlive } : {}),
        },
      } as const;
      const scanner = makeUrlScanner({ http: http.http }, { okCodes });
      const retries: boolean[] = [];
      const run = await runExitUnderClock(
        scanner.scan(appId, {
          plan: { ...plan, services: { [web]: service } },
          urls: urlsOf([publishedEndpoint(web, "http", port)]),
          onAttempt: (attempt) =>
            Effect.sync(() => {
              retries.push(attempt.willRetry ?? false);
            }),
        }),
        "10 seconds",
      );
      expect(successOf(run.exit).endpoints[0]?.verdict).toBe(verdict);
      expect(http.requests).toHaveLength(count);
      expect(retries).toEqual(count === 1 ? [false] : [true, true, false]);
    },
  );

  test.each([
    { label: "ENOTFOUND", result: httpFailure(errno("ENOTFOUND")), cause: "dns" },
    { label: "EAI_AGAIN", result: httpFailure(errno("EAI_AGAIN")), cause: "dns" },
    { label: "ECONNREFUSED", result: httpFailure(errno("ECONNREFUSED")), cause: "connection" },
    { label: "ECONNRESET", result: httpFailure(errno("ECONNRESET")), cause: "connection" },
    { label: "EPROTO", result: httpFailure(errno("EPROTO")), cause: "tls" },
    { label: "an uncoded message", result: httpFailure("connection refused"), cause: undefined },
    {
      label: "a missing custom CA",
      result: httpFailure(trustError("missing-custom-ca")),
      cause: "tls",
      trustKind: "missing-custom-ca",
    },
    {
      label: "an invalid certificate",
      result: httpFailure(trustError("certificate-invalid")),
      cause: "tls",
      trustKind: "certificate-invalid",
    },
    {
      label: "TLS interception",
      result: httpFailure(trustError("tls-interception")),
      cause: "tls",
      trustKind: "tls-interception",
    },
    {
      label: "a proxy tunnel refusal",
      result: httpFailure(trustError("proxy-tunnel-refused")),
      cause: "proxy",
      trustKind: "proxy-tunnel-refused",
    },
    {
      label: "proxy authentication",
      result: httpFailure(trustError("proxy-authentication")),
      cause: "proxy",
      trustKind: "proxy-authentication",
    },
    {
      label: "a blocked endpoint",
      result: httpFailure(trustError("blocked-endpoint")),
      cause: undefined,
      trustKind: "blocked-endpoint",
    },
  ] as const)("reports cause $cause for $label", async ({ result, cause, ...row }) => {
    // Given a transport failure the scanner can classify.
    const http = requestSequence([result]);
    const scanner = makeUrlScanner({ http: http.http }, { retry: 1 });
    // When the scan finishes.
    const scanned = await drive(scanner.scan(appId, webUrls));
    // Then the endpoint carries the cause, and the trust kind only for a certificate problem.
    expect(scanned.endpoints[0]?.verdict).toBe("lando-error");
    expect(scanned.endpoints[0]?.cause).toBe(cause);
    expect(scanned.endpoints[0]?.trustKind).toBe("trustKind" in row ? row.trustKind : undefined);
  });

  test.each([
    { marker: "no-route", status: 404, cause: "no-route" },
    { marker: "upstream-unreachable", status: 502, cause: "upstream" },
    { marker: "other", status: 418, cause: undefined },
    { marker: undefined, status: 502, cause: undefined },
  ] as const)("reports marker $marker as cause $cause", async ({ marker, status, cause }) => {
    // Given a router-marked response on a service with no idle listener.
    const http = requestSequence([
      httpStatus(status, marker === undefined ? {} : { "x-lando-router": marker }),
    ]);
    const scanner = makeUrlScanner({ http: http.http }, { retry: 1 });
    // When the scan finishes.
    const scanned = await drive(scanner.scan(appId, webUrls));
    // Then only a marker that identifies a Lando failure supplies a cause.
    expect(scanned.endpoints[0]?.cause).toBe(cause);
  });

  test.each([
    { label: "a refused connection", result: httpFailure(errno("ECONNREFUSED")), verdict: "expected" },
    { label: "an unresolved host", result: httpFailure(errno("ENOTFOUND")), verdict: "lando-error" },
  ] as const)("applies the idle rule to $label on a loopback URL", async ({ result, verdict }) => {
    // Given an idle Node service and a transport failure on its expected listener.
    const service = {
      ...servicePlan,
      listenerAuthority: {
        owner: "application",
        port: PortNumber.make(8080),
        daemon: "Node.js",
        variables: ["PORT"],
        keepAlive: true,
      },
    } as const;
    const http = requestSequence([result]);
    const scanner = makeUrlScanner({ http: http.http }, { retry: 1 });
    // When the scan finishes.
    const scanned = await drive(
      scanner.scan(appId, { plan: { ...plan, services: { [web]: service } }, ...webUrls }),
    );
    // Then only a refused loopback connection is idle, with its own next step and no cause.
    expect(scanned.endpoints[0]?.verdict).toBe(verdict);
    if (verdict === "expected") {
      expect(scanned.endpoints[0]?.detail).toBe("nothing is listening on port 8080 yet");
      expect(scanned.endpoints[0]?.next).toBe("Start your server or set `command:` in your Landofile.");
      expect(scanned.endpoints[0]?.cause).toBeUndefined();
    } else {
      expect(scanned.endpoints[0]?.detail).toContain("ENOTFOUND");
      expect(scanned.endpoints[0]?.next).toBeUndefined();
      expect(scanned.endpoints[0]?.cause).toBe("dns");
    }
  });

  test("redacts transport failures before they leave the scanner", async () => {
    const http = requestSequence([httpFailure(`proxy saw ${secret}`)]);
    const scanner = makeUrlScanner({ http: http.http }, { retry: 1 });

    const redacted = await drive(withFakeRedaction(scanner.scan(appId, webUrls)));
    expect(redacted.endpoints[0]?.outcome).toBe("red");
    expect(redacted.endpoints[0]?.detail).not.toContain(secret);
    expect(redacted.endpoints[0]?.detail).toContain(marker);

    const fallbackHttp = requestSequence([httpFailure("proxy saw MY_TOKEN=abc123")]);
    const fallback = await drive(
      makeUrlScanner({ http: fallbackHttp.http }, { retry: 1 }).scan(appId, webUrls),
    );
    expect(fallback.endpoints[0]?.detail).not.toContain("abc123");
    expect(fallback.endpoints[0]?.detail).toContain("[redacted]");
  });

  test("satisfies the SDK scanner contract", async () => {
    const scanner = makeUrlScanner({ http: requestSequence([httpStatus(200)]).http });

    const exit = await driveExit(runScannerContract(scanner));

    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isFailure(exit)) throw new Error(`Contract failure: ${JSON.stringify(failureOf(exit))}`);
  });
});
