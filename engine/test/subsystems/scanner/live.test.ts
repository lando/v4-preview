import { describe, expect, test } from "bun:test";
import { AbsolutePath, type AppPlan, ProviderId, type ScanPlan, ServiceName } from "@lando/sdk/schema";
import { DateTime } from "effect";

import * as liveModule from "../../../src/subsystems/scanner/live.ts";
import { appId, drive, httpStatus, publishedEndpoint, requestSequence, urlsOf } from "./support.ts";

const { makeUrlScanner } = liveModule;

const web = ServiceName.make("web");
const db = ServiceName.make("db");

const planWithScanner = (scanner: ScanPlan): AppPlan => ({
  id: appId,
  name: "myapp",
  slug: "myapp",
  root: AbsolutePath.make("/tmp/myapp"),
  provider: ProviderId.make("test"),
  routes: [],
  stores: [],
  fileSync: [],
  metadata: { resolvedAt: DateTime.makeUnsafe(0), source: "test", runtime: 4 },
  extensions: {},
  services: {
    [web]: {
      name: web,
      type: "web",
      provider: ProviderId.make("test"),
      environment: {},
      mounts: [],
      endpoints: [],
      routes: [],
      dependsOn: [],
      hostAliases: [],
      metadata: { resolvedAt: DateTime.makeUnsafe(0), source: "test", runtime: 4 },
      extensions: {},
      scanner,
    },
  },
});

describe("makeUrlScanner", () => {
  test("plan okCodes override scanner defaults for that service only", async () => {
    // Given two HTTP services, only one with resolved scan settings.
    const http = requestSequence([httpStatus(418)]);
    const scanner = makeUrlScanner({ http: http.http }, { retry: 1, okCodes: [404] });
    const plan = planWithScanner({
      enabled: true,
      path: "/ready",
      okCodes: [418],
      retries: 0,
      timeoutMs: 1000,
    });
    // When scanning both services' URLs under the plan.
    const result = await drive(
      scanner.scan(appId, {
        plan,
        urls: urlsOf([publishedEndpoint(web, "http", 8080), publishedEndpoint(db, "http", 8081)]),
      }),
    );
    // Then the override does not leak to the service absent from the plan.
    expect(result.endpoints.map(({ url, outcome }) => ({ url, outcome }))).toEqual([
      { url: "http://localhost:8080/", outcome: "green" },
      { url: "http://localhost:8081/", outcome: "yellow" },
    ]);
    expect(http.requests.map(({ url }) => url)).toEqual(result.endpoints.map(({ url }) => url));
  });

  test("plan-disabled service is skipped entirely", async () => {
    // Given a disabled service alongside an unconfigured service.
    const http = requestSequence([httpStatus(200)]);
    const scanner = makeUrlScanner({ http: http.http });
    const plan = planWithScanner({
      enabled: false,
      path: "/ready",
      okCodes: [],
      retries: 0,
      timeoutMs: 1000,
    });
    // When scanning both services' URLs under the plan.
    const result = await drive(
      scanner.scan(appId, {
        plan,
        urls: urlsOf([publishedEndpoint(web, "http", 8080), publishedEndpoint(db, "http", 8081)]),
      }),
    );
    // Then the disabled service produces neither requests nor results.
    expect(http.requests.map(({ url }) => url)).toEqual(["http://localhost:8081/"]);
    expect(result.endpoints.map(({ service }) => service)).toEqual([db]);
  });

  test("scans http endpoints through the HttpClient chokepoint and resolves green", async () => {
    const http = requestSequence([httpStatus(200)]);
    const scanner = makeUrlScanner({ http: http.http });

    expect(scanner.id).toBe("http-probe");

    const result = await drive(scanner.scan(appId, { urls: urlsOf([publishedEndpoint(web, "http", 8080)]) }));

    expect(result).toEqual({
      appId,
      endpoints: [
        {
          service: web,
          url: "http://localhost:8080/",
          reachable: true,
          verdict: "ready",
          statusCode: 200,
          outcome: "green",
        },
      ],
    });
    expect(http.requests).toHaveLength(1);
    expect(http.requests[0]?.method).toBe("GET");
    expect(http.requests[0]?.redirect).toBe("manual");
    expect(http.requests[0]?.callerId).toBe("url-scanner");
  });

  test("probes nothing when no URL is supplied", async () => {
    // Given a scanner whose HTTP client would answer.
    const http = requestSequence([httpStatus(200)]);
    const scanner = makeUrlScanner({ http: http.http });
    // When the caller supplies no URLs.
    const result = await drive(scanner.scan(appId, { urls: [] }));
    // Then nothing is requested and no endpoint is reported.
    expect(result).toEqual({ appId, endpoints: [] });
    expect(http.requests).toEqual([]);
  });

  test("maxRedirects maps onto the outbound request and the supplied URL is requested as given", async () => {
    const http = requestSequence([httpStatus(204)]);
    const scanner = makeUrlScanner({ http: http.http }, { maxRedirects: 3, timeoutSeconds: 2 });

    const result = await drive(
      scanner.scan(appId, { urls: urlsOf([publishedEndpoint(web, "https", 8443)], "/healthz") }),
    );

    expect(result.endpoints[0]?.url).toBe("https://localhost:8443/healthz");
    expect(result.endpoints[0]?.outcome).toBe("green");
    expect(http.requests[0]?.url).toBe("https://localhost:8443/healthz");
    expect(http.requests[0]?.redirect).toBe("follow");
    expect(http.requests[0]?.method).toBe("GET");
  });

  test("skips supplied non-HTTP URLs", async () => {
    // Given: the caller supplies host-facing URLs, including router authorities.
    const http = requestSequence([httpStatus(200)]);
    const scanner = makeUrlScanner({ http: http.http });
    const plan = planWithScanner({
      enabled: true,
      path: "/ready",
      okCodes: [],
      retries: 0,
      timeoutMs: 1000,
    });

    // When
    const result = await drive(
      scanner.scan(appId, {
        plan,
        urls: [
          ...["tcp", "udp", "redis", "valkey", "postgresql", "memcached"].map((protocol) => ({
            service: db,
            url: `${protocol}://localhost:9080/`,
          })),
          { service: web, url: "https://web.demo.lndo.site:4443/ready" },
          { service: web, url: "http://localhost:8080/ready" },
        ],
      }),
    );

    // Then: only the HTTP(S) URLs are probed.
    expect(result.endpoints.map(({ url, outcome }) => ({ url, outcome }))).toEqual([
      { url: "https://web.demo.lndo.site:4443/ready", outcome: "green" },
      { url: "http://localhost:8080/ready", outcome: "green" },
    ]);
    expect(http.requests.map(({ url }) => url)).toEqual([
      "https://web.demo.lndo.site:4443/ready",
      "http://localhost:8080/ready",
    ]);
  });

  test("skips supplied wildcard hostnames but scans a concrete hostname with a star in the path", async () => {
    const http = requestSequence([httpStatus(200)]);
    const scanner = makeUrlScanner({ http: http.http });

    const result = await drive(
      scanner.scan(appId, {
        urls: [
          { service: web, url: "http://*.x.test/" },
          { service: web, url: "http://x.test/a*b" },
        ],
      }),
    );

    expect(http.requests.map(({ url }) => url)).toEqual(["http://x.test/a*b"]);
    expect(result.endpoints.map(({ url, outcome }) => ({ url, outcome }))).toEqual([
      { url: "http://x.test/a*b", outcome: "green" },
    ]);
  });

  test("reports malformed supplied URLs instead of silently skipping them", async () => {
    const http = requestSequence([httpStatus(200)]);
    const scanner = makeUrlScanner({ http: http.http }, { retry: 1 });

    const result = await drive(scanner.scan(appId, { urls: [{ service: web, url: "http://[broken" }] }));

    expect(result.endpoints).toEqual([
      {
        service: web,
        url: "http://[broken",
        reachable: false,
        verdict: "lando-error",
        outcome: "red",
        detail: "InvalidUrl error (GET http://[broken)",
      },
    ]);
    expect(http.requests).toEqual([]);
  });

  test("enabled false probes no supplied URL", async () => {
    const http = requestSequence([httpStatus(200)]);
    const scanner = makeUrlScanner({ http: http.http }, { enabled: false });

    const result = await drive(scanner.scan(appId, { urls: urlsOf([publishedEndpoint(web, "http", 8080)]) }));

    expect(result).toEqual({ appId, endpoints: [] });
    expect(http.requests).toHaveLength(0);
  });
});
