import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { layer as httpClientLayer } from "@lando/http-client/live";

import { AbsolutePath, AppId, type AppPlan, ProviderId, type ScanPlan, ServiceName } from "@lando/sdk/schema";
import { UrlScanner } from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { startupScanUrls } from "../../../src/operations/post-start-scan.ts";
import * as ProviderUrlScanner from "../../../src/subsystems/scanner/live.ts";

const web = ServiceName.make("web");
const appId = AppId.make("real-scan");

let server: ReturnType<typeof Bun.serve> | undefined;
let port = 0;
let userAgent: string | null = null;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch: (request) => {
      userAgent = request.headers.get("user-agent");
      if (new URL(request.url).pathname === "/endless") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("still streaming"));
            },
          }),
        );
      }
      return new URL(request.url).pathname === "/healthz"
        ? new Response(null, { status: 204 })
        : new Response("boom", { status: 500 });
    },
  });
  port = server.port ?? 0;
});

afterAll(() => {
  server?.stop(true);
});

const planWith = (scanner: ScanPlan): AppPlan =>
  makeAppPlanFixture({
    id: appId,
    name: "real-scan",
    slug: "real-scan",
    root: AbsolutePath.make("/tmp/real-scan"),
    provider: ProviderId.make(TestRuntimeProvider.id),
    services: {
      [web]: makeServicePlanFixture({
        name: web,
        scanner,
        type: "nginx",
        provider: ProviderId.make(TestRuntimeProvider.id),
        endpoints: [{ kind: "published", protocol: "http", port: 80, publication: {} }],
      }),
    },
  });

const scanAgainst = (hostPort: number, scanner: ScanPlan) => {
  const plan = planWith(scanner);
  // The row a running service with one loopback HTTP publication reports.
  const urls = startupScanUrls(plan, [
    {
      name: web,
      state: "running",
      connections: [
        {
          scope: "host",
          source: "publication",
          binding: "assigned",
          state: "active",
          protocol: "http",
          host: "localhost",
          port: hostPort,
          url: `http://localhost:${hostPort}`,
          alternateUrls: [],
          endpoint: { port: 80, transport: "tcp", names: [], primary: true },
        },
      ],
      routes: [],
    },
  ]);
  return Effect.runPromise(
    Effect.flatMap(UrlScanner, (service) => service.scan(appId, { plan, urls })).pipe(
      Effect.provide(ProviderUrlScanner.layer),
      Effect.provide(httpClientLayer),
    ),
  );
};

describe("post-start URL scan against a real socket", () => {
  test("accepts real response headers without waiting for an endless body", async () => {
    // Given: the socket serves a body that never reaches EOF.
    const settings = { enabled: true, path: "/endless", okCodes: [], retries: 0, timeoutMs: 250 };
    // When: the live scanner probes that URL.
    const result = await scanAgainst(port, settings);
    // Then: receiving headers is sufficient for a green verdict.
    expect(result.endpoints[0]).toMatchObject({ outcome: "green", statusCode: 200 });
  });

  test("green when the resolved path answers with an accepted status", async () => {
    // Given: a real server answering 204 only on /healthz.
    const result = await scanAgainst(port, {
      enabled: true,
      path: "/healthz",
      okCodes: [204],
      retries: 0,
      timeoutMs: 5000,
    });
    // Then
    expect(result.endpoints).toHaveLength(1);
    expect(result.endpoints[0]?.url).toBe(`http://localhost:${port}/healthz`);
    expect(result.endpoints[0]?.outcome).toBe("green");
    expect(result.endpoints[0]?.reachable).toBe(true);
  });

  test("names itself, so an app can tell the check from a visitor", async () => {
    await scanAgainst(port, { enabled: true, path: "/", okCodes: [], retries: 0, timeoutMs: 5000 });
    expect(userAgent).toBe("Lando URL check");
  });

  test("yellow with the real status when the answer is outside the accepted set", async () => {
    const result = await scanAgainst(port, {
      enabled: true,
      path: "/",
      okCodes: [],
      retries: 0,
      timeoutMs: 5000,
    });
    expect(result.endpoints[0]?.outcome).toBe("yellow");
    expect(result.endpoints[0]?.detail).toContain("HTTP 500");
  });

  test("red when nothing listens, bounded by the resolved deadline", async () => {
    const closed = Bun.serve({ port: 0, fetch: () => new Response("x") });
    const deadPort = closed.port ?? 0;
    closed.stop(true);
    const started = Date.now();
    const result = await scanAgainst(deadPort, {
      enabled: true,
      path: "/",
      okCodes: [],
      retries: 1,
      timeoutMs: 5000,
    });
    expect(result.endpoints[0]?.outcome).toBe("red");
    expect(Date.now() - started).toBeLessThan(5000);
  });

  test("a disabled service is never requested", async () => {
    const result = await scanAgainst(port, {
      enabled: false,
      path: "/healthz",
      okCodes: [204],
      retries: 0,
      timeoutMs: 5000,
    });
    expect(result.endpoints).toEqual([]);
  });
});
