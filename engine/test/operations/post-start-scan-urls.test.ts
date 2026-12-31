import { expect, test } from "bun:test";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { LandoEvent } from "@lando/sdk/events";
import { type ServiceConnection, ServiceName, type ServiceRoute } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { runPostStartScan, startupScanUrls } from "../../src/operations/post-start-scan.ts";
import { prepareScanAddress } from "../../src/subsystems/scanner/connection-targets.ts";
import { byTag, plan, web } from "./start-progress-topology-support.ts";

const host = (url: string) =>
  ({
    scope: "host",
    source: "publication",
    binding: "assigned",
    state: "active",
    protocol: "http",
    host: URL.parse(url)?.hostname ?? "localhost",
    port: 8080,
    url,
    alternateUrls: [],
    endpoint: { port: 3000, transport: "tcp", names: [], primary: true },
  }) satisfies ServiceConnection;

test("scans only active assigned host HTTP connections and deduplicates them", () => {
  const assigned = host("http://localhost:8080");
  const connections: ServiceConnection[] = [
    assigned,
    assigned,
    { ...assigned, state: "inactive" },
    { ...assigned, state: "unknown" },
    { ...assigned, protocol: "tcp", url: "tcp://localhost:8080" },
    { ...assigned, scope: "app", source: "listener" },
    {
      scope: "host",
      source: "publication",
      binding: "pending",
      protocol: "http",
      state: "unknown",
      host: "localhost",
      endpoint: assigned.endpoint,
    },
  ];
  const urls = startupScanUrls(plan, [{ name: "web", state: "running", connections, routes: [] }]);
  expect(urls).toEqual([
    { service: web.name, url: "http://localhost:8080/", endpoint: assigned.endpoint, via: "publication" },
  ]);
});

test("skips a hostname pattern but scans a concrete route with an asterisk in its path", () => {
  const url = "https://web.demo.test/files/*";
  const exact = {
    endpoint: host(url).endpoint,
    host: "web.demo.test",
    binding: "assigned",
    state: "active",
    protocol: "https",
    port: 443,
    pathPrefix: "/files/*",
    hostMatch: "exact",
    url,
  } satisfies ServiceRoute;
  const { url: _url, ...route } = exact;
  const pattern = { ...route, host: "*.demo.test", hostMatch: "pattern" } satisfies ServiceRoute;
  const urls = startupScanUrls(plan, [
    { name: "web", state: "running", connections: [], routes: [pattern, exact] },
  ]);
  expect(urls).toEqual([
    { service: web.name, url: "https://web.demo.test/files/*/", endpoint: exact.endpoint, via: "route" },
  ]);
});

test("preserves route prefixes when appending a configured scanner path", () => {
  const planned = {
    ...plan,
    services: {
      [web.name]: {
        ...web,
        scanner: { enabled: true, path: "/ready", okCodes: [], retries: 0, timeoutMs: 1000 },
      },
    },
  };
  const urls = startupScanUrls(planned, [
    {
      name: "web",
      state: "ready",
      connections: [],
      routes: [
        {
          endpoint: host("https://web.demo.test/api").endpoint,
          host: "web.demo.test",
          binding: "assigned",
          state: "active",
          protocol: "https",
          port: 443,
          pathPrefix: "/api",
          hostMatch: "exact",
          url: "https://web.demo.test/api",
        },
      ],
    },
  ]);
  expect(urls).toEqual([
    {
      service: web.name,
      url: "https://web.demo.test/api/ready",
      endpoint: host("https://web.demo.test/api").endpoint,
      via: "route",
    },
  ]);
});

test("keeps an unparseable route address as a target with a problem instead of throwing", () => {
  const exact = {
    endpoint: host("http://localhost:8080").endpoint,
    host: "web.123",
    binding: "assigned",
    state: "active",
    protocol: "http",
    port: 8000,
    pathPrefix: "",
    hostMatch: "exact",
    url: "http://web.123:8000",
  } satisfies ServiceRoute;
  const urls = startupScanUrls(plan, [{ name: "web", state: "running", connections: [], routes: [exact] }]);
  expect(urls).toMatchObject([
    {
      service: web.name,
      url: "http://web.123:8000/",
      endpoint: exact.endpoint,
      via: "route",
    },
  ]);
  expect(urls[0]?.problem).toContain("http://web.123:8000/");
});

test.each([
  ["http://h", "///evil.test/x", "http://h/evil.test/x"],
  ["http://h", "/ready?full=1", "http://h/ready?full=1"],
  ["http://h:8000", "/", "http://h:8000/"],
  ["https://h/api", "/healthz", "https://h/api/healthz"],
])("joins %s and %s as text into %s", (base, path, expected) => {
  expect(prepareScanAddress({ url: base, host: "h" }, path)).toEqual({ url: expected });
});

test("marks an address a URL parser rewrites as a problem", () => {
  const address = prepareScanAddress({ url: "http://127.1:8000", host: "127.1" }, "/");
  expect(address.url).toBe("http://127.1:8000/");
  expect(address.problem).toContain("http://127.1:8000/");
});

test.each([
  ["http://[0:0:0:0:0:0:0:1]:8080", "0:0:0:0:0:0:0:1", "http://[0:0:0:0:0:0:0:1]:8080/"],
  ["https://[::1]:8443", "::1", "https://[::1]:8443/"],
  ["http://[::]:8000", "::", "http://[::]:8000/"],
])("accepts IPv6 publication %s as requestable", (url, host, expected) => {
  expect(prepareScanAddress({ url, host }, "/")).toEqual({ url: expected });
});

test("keeps an expanded IPv6 publication requestable", () => {
  const assigned = {
    ...host("http://[0:0:0:0:0:0:0:1]:8080"),
    host: "0:0:0:0:0:0:0:1",
    url: "http://[0:0:0:0:0:0:0:1]:8080",
  } satisfies ServiceConnection;
  const urls = startupScanUrls(plan, [
    { name: "web", state: "running", connections: [assigned], routes: [] },
  ]);
  expect(urls).toEqual([
    {
      service: web.name,
      url: "http://[0:0:0:0:0:0:0:1]:8080/",
      endpoint: assigned.endpoint,
      via: "publication",
    },
  ]);
  expect(urls[0]?.problem).toBeUndefined();
});

test("never probes disabled or non-HTTP targets", async () => {
  let calls = 0;
  const disabledPlan = {
    ...plan,
    services: {
      [web.name]: {
        ...web,
        scanner: { enabled: false, path: "/", okCodes: [], retries: 0, timeoutMs: 1000 },
      },
    },
  };
  await Effect.runPromise(
    runPostStartScan({
      plan: disabledPlan,
      scanner: {
        id: "test",
        scan: () =>
          Effect.sync(() => {
            calls++;
            return { appId: plan.id, endpoints: [] };
          }),
      },
      events: {
        publish: () =>
          Effect.sync(() => {
            calls++;
          }),
      },
      urls: [
        { service: web.name, url: "http://localhost:8080/" },
        { service: ServiceName.make("db"), url: "tcp://localhost:5432" },
      ],
    }),
  );
  expect(calls).toBe(0);
});

test("redacts an unrequestable address before it reaches the check or an event", async () => {
  // Given a route no URL parser accepts and a scan path that carries a secret.
  const planned = {
    ...plan,
    services: {
      [web.name]: {
        ...web,
        scanner: { enabled: true, path: "/health?MY_TOKEN=abc123", okCodes: [], retries: 0, timeoutMs: 1000 },
      },
    },
  };
  const urls = startupScanUrls(planned, [
    {
      name: "web",
      state: "running",
      connections: [],
      routes: [
        {
          endpoint: host("http://localhost:8080").endpoint,
          host: "web.123",
          binding: "assigned",
          state: "active",
          protocol: "http",
          port: 8000,
          pathPrefix: "",
          hostMatch: "exact",
          url: "http://web.123:8000",
        },
      ],
    },
  ]);
  const published: unknown[] = [];
  // When the post-start scan settles it.
  const checks = await Effect.runPromise(
    runPostStartScan({
      plan: planned,
      scanner: { id: "test", scan: (appId) => Effect.succeed({ appId, endpoints: [] }) },
      events: { publish: (event) => Effect.sync(() => void published.push(event)) },
      urls,
    }),
  );
  // Then the address it names is redacted like any scanner detail.
  expect(checks).toMatchObject([{ verdict: "lando-error" }]);
  expect(JSON.stringify([checks, published])).not.toContain("abc123");
  expect(checks[0]?.detail).toContain("[redacted]");
});

test("keeps task rows distinct when redaction gives two URLs the same check id", async () => {
  // Given two URLs that differ only in a secret the redactor masks.
  const urls = ["abc123", "def456"].map((secret) => ({
    service: web.name,
    url: `http://localhost:8080/?MY_TOKEN=${secret}`,
  }));
  const published: LandoEvent[] = [];
  // When the scan runs.
  const checks = await Effect.runPromise(
    runPostStartScan({
      plan,
      scanner: {
        id: "test",
        scan: (appId, options) =>
          Effect.succeed({
            appId,
            endpoints: options.urls.map(({ service, url }) => ({
              service,
              url,
              reachable: true,
              verdict: "ready" as const,
            })),
          }),
      },
      events: {
        publish: (event) =>
          Effect.sync(() => {
            if (Schema.is(LandoEvent)(event)) published.push(event);
          }),
      },
      urls,
    }),
  );
  // The result and task tree carry the same distinct, masked ids.
  const checkIds = checks.map(({ id }) => id);
  expect(checkIds).toEqual([1, 2].map((n) => `${n}:http:web:http://localhost:8080/?MY_TOKEN=[redacted]`));
  const output = createStandaloneRedactor("secrets", { hostEnv: {} });
  expect(checkIds.map((id) => output.redactString(id))).toEqual(checkIds);
  expect(JSON.stringify([checks, published])).not.toMatch(/abc123|def456/);
  const ids = byTag(published, "task.tree.start").flatMap(({ children }) => children.map(({ id }) => id));
  expect(ids).toHaveLength(2);
  expect(new Set(ids).size).toBe(2);
  expect(ids.every((id, index) => id.endsWith(checkIds[index] ?? ""))).toBe(true);
});
