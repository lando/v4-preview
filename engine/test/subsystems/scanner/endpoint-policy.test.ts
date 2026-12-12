import { expect, test } from "bun:test";
import { type AppPlan, type EndpointPlan, ServiceName } from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { runPostStartScan, startupScanUrls } from "../../../src/operations/post-start-scan.ts";
import { makeUrlScanner } from "../../../src/subsystems/scanner/live.ts";
import { plan, web } from "../../operations/start-progress-topology-support.ts";
import { drive, httpStatus, publishedEndpoint, requestSequence, urlsOf } from "./support.ts";

const service = ServiceName.make("storage");
const endpoints: readonly EndpointPlan[] = [
  { kind: "internal", protocol: "http", port: 9000, scan: { path: "/minio/health/live", okCodes: [418] } },
  { kind: "internal", protocol: "http", port: 9001, scan: { path: "/", okCodes: [] } },
];
const planned: AppPlan = makeAppPlanFixture({
  ...plan,
  services: {
    [service]: makeServicePlanFixture({
      ...web,
      name: service,
      type: "minio",
      endpoints,
      scanner: { enabled: true, path: "/fallback", okCodes: [403], retries: 0, timeoutMs: 1000 },
    }),
  },
  primaryService: plan.primaryService,
});
const connections = [9000, 9001].map((port) => ({
  ...publishedEndpoint(service, "http", port + 10000),
  endpoint: { port, transport: "tcp" as const, names: [], primary: false },
}));

test("startup targets skip patterns and deduplicate after appending the scan path", () => {
  // Given a publication and an exact route that name the same URL once the path is appended.
  const { service: _, ...publication } = publishedEndpoint(service, "http", 19000);
  const exactHost = {
    host: "localhost",
    protocol: "http",
    port: 19000,
    pathPrefix: "/",
    endpoint: publication.endpoint,
    binding: "assigned",
    state: "active",
  } as const;
  // When startup builds its targets.
  const urls = startupScanUrls(planned, [
    {
      name: service,
      state: "running",
      connections: [publication],
      routes: [
        { ...exactHost, host: "*.test", hostMatch: "pattern" },
        { ...exactHost, hostMatch: "exact", url: "http://localhost:19000/" },
      ],
    },
  ]);
  // Then the pattern is skipped and the shared URL is scanned once.
  expect(urls.map(({ url }) => url)).toEqual(["http://localhost:19000/fallback"]);
});

test("post-start passes endpoint refs through to status-policy selection", async () => {
  // Given
  const http = requestSequence([httpStatus(418)]);
  const scanner = makeUrlScanner({ http: http.http });
  // When
  const checks = await drive(
    runPostStartScan({
      scanner,
      plan: planned,
      events: { publish: () => Effect.void },
      urls: startupScanUrls(planned, [{ name: service, state: "running", connections, routes: [] }]),
    }),
  );
  // Then
  expect(checks.map(({ verdict }) => verdict)).toEqual(["ready", "app-error"]);
});

test("endpoint defaults never enable a plan-disabled service", async () => {
  // Given
  const http = requestSequence([httpStatus(200)]);
  const scanner = makeUrlScanner({ http: http.http });
  const disabled: AppPlan = makeAppPlanFixture({
    ...planned,
    services: {
      [service]: makeServicePlanFixture({
        ...web,
        name: service,
        endpoints,
        scanner: { enabled: false, path: "/", okCodes: [], retries: 0, timeoutMs: 1000 },
      }),
    },
    primaryService: planned.primaryService,
  });
  // When
  const result = await drive(scanner.scan(plan.id, { plan: disabled, urls: urlsOf(connections) }));
  const startup = startupScanUrls(disabled, [{ name: service, state: "running", connections, routes: [] }]);
  // Then
  expect(result.endpoints).toEqual([]);
  expect(startup).toEqual([]);
  expect(http.requests).toEqual([]);
});

test("supplied refs select status policy without appending a second path or guessing the host port", async () => {
  // Given
  const http = requestSequence([httpStatus(418)]);
  const scanner = makeUrlScanner({ http: http.http });
  const urls = startupScanUrls(planned, [{ name: service, state: "running", connections, routes: [] }]);
  // When
  const result = await drive(scanner.scan(plan.id, { plan: planned, urls }));
  // Then
  expect(result.endpoints.map(({ verdict }) => verdict)).toEqual(["ready", "app-error"]);
  expect(http.requests.map(({ url }) => url)).toEqual([
    "http://localhost:19000/minio/health/live",
    "http://localhost:19001/",
  ]);
});

test("route prefixes are included exactly once with endpoint-specific paths", () => {
  // Given
  const connection = connections[0];
  if (connection === undefined) throw new Error("missing fixture");
  // When
  const urls = startupScanUrls(planned, [
    {
      name: service,
      state: "running",
      connections: [],
      routes: [
        {
          host: "storage.test",
          endpoint: connection.endpoint,
          binding: "assigned",
          state: "active",
          protocol: "https",
          port: 443,
          hostMatch: "exact",
          pathPrefix: "/storage",
          url: "https://storage.test/storage",
        },
      ],
    },
  ]);
  // Then
  expect(urls.map(({ url }) => url)).toEqual(["https://storage.test/storage/minio/health/live"]);
});

test("missing endpoint refs use service policy even when the URL resembles a known listener", async () => {
  // Given
  const http = requestSequence([httpStatus(403)]);
  const scanner = makeUrlScanner({ http: http.http });
  // When
  const result = await drive(
    scanner.scan(plan.id, {
      plan: planned,
      urls: [{ service, url: "http://localhost:9000/already-complete" }],
    }),
  );
  // Then
  expect(result.endpoints[0]?.verdict).toBe("ready");
  expect(http.requests.map(({ url }) => url)).toEqual(["http://localhost:9000/already-complete"]);
});

test("historical plans without endpoint scan metadata use service fallback without type inference", async () => {
  // Given
  const http = requestSequence([httpStatus(403)]);
  const scanner = makeUrlScanner({ http: http.http });
  const historical: AppPlan = makeAppPlanFixture({
    ...planned,
    services: {
      [service]: makeServicePlanFixture({
        ...web,
        name: service,
        type: "minio",
        scanner: { enabled: true, path: "/legacy", okCodes: [403], retries: 0, timeoutMs: 1000 },
        endpoints: endpoints.map(({ scan: _scan, ...endpoint }) => endpoint),
      }),
    },
    primaryService: planned.primaryService,
  });
  // When
  const urls = startupScanUrls(historical, [{ name: service, state: "running", connections, routes: [] }]);
  const result = await drive(scanner.scan(plan.id, { plan: historical, urls }));
  // Then
  expect(result.endpoints.map(({ url, verdict }) => ({ url, verdict }))).toEqual([
    { url: "http://localhost:19000/legacy", verdict: "ready" },
    { url: "http://localhost:19001/legacy", verdict: "ready" },
  ]);
});
