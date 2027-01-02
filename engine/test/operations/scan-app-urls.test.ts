import { expect, test } from "bun:test";
import {
  type AppPlan,
  type ServiceConnection,
  ServiceName,
  type ServicePlan,
  type ServiceRoute,
  type StartedService,
} from "@lando/sdk/schema";
import {
  type CommandSpec,
  EventService,
  type ExecTarget,
  type ScanEndpoint,
  UrlScanner,
  type UrlScannerShape,
} from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Exit, Stream } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { scanAppUrls, scanSelectedAppUrls } from "../../src/operations/scan-app-urls.ts";
import { makeUrlScanner } from "../../src/subsystems/scanner/live.ts";
import { plan, web } from "./start-progress-topology-support.ts";

const endpoint = { port: 3000, transport: "tcp", names: [], primary: true } as const;
const service: ServicePlan = makeServicePlanFixture({
  ...web,
  endpoints: [
    { kind: "published", protocol: "http", port: 3000, primary: true, publication: { hostPort: 3000 } },
  ],
});
const worker = ServiceName.make("worker");
const planned: AppPlan = makeAppPlanFixture({
  ...plan,
  services: { [web.name]: service, [worker]: makeServicePlanFixture({ ...service, name: worker }) },
  primaryService: plan.primaryService,
});

const publication = (url: string, state: ServiceConnection["state"] = "active") =>
  ({
    scope: "host",
    source: "publication",
    binding: "assigned",
    state,
    protocol: "http",
    host: "localhost",
    port: Number(URL.parse(url)?.port),
    url,
    alternateUrls: [],
    endpoint,
  }) satisfies ServiceConnection;
const route = {
  host: "web.test",
  hostMatch: "exact",
  protocol: "https",
  port: 443,
  pathPrefix: "",
  url: "https://web.test",
  endpoint,
  binding: "assigned",
  state: "active",
} satisfies ServiceRoute;
const services: readonly StartedService[] = [
  {
    name: "web",
    state: "running",
    connections: [
      publication("http://localhost:3000"),
      { ...publication("tcp://localhost:9000"), protocol: "tcp" },
    ],
    routes: [route],
  },
  {
    name: "worker",
    state: "stopped",
    connections: [publication("http://localhost:3001", "inactive")],
    routes: [],
  },
];
const webIds = ["http:web:http://localhost:3000/", "http:web:https://web.test/"];

const harness = (answer: (url: string) => Partial<ScanEndpoint> = () => ({})) => {
  const scanned: string[] = [];
  const observed: ExecTarget[] = [];
  const scanner: UrlScannerShape = {
    id: "test",
    scan: (appId, options) =>
      Effect.sync(() => {
        scanned.push(...options.urls.map(({ url }) => url));
        return {
          appId,
          endpoints: options.urls.map(({ service, url }) => ({
            service,
            url,
            reachable: true,
            verdict: "ready" as const,
            statusCode: 200,
            ...answer(url),
          })),
        };
      }),
  };
  const provider = {
    execStream: (target: ExecTarget, _command: CommandSpec) => {
      observed.push(target);
      return Stream.make(
        {
          kind: "stdout" as const,
          chunk: new TextEncoder().encode(
            "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n" +
              "0: 0100007F:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000 0 0 1\n",
          ),
        },
        { exitCode: 0 },
      );
    },
  };
  const events = EventService.of({
    publish: () => Effect.void,
    subscribe: () => Stream.die("not used"),
    subscribeQueue: Effect.die("not used"),
    waitFor: () => Effect.die("not used"),
    subscribeWithHistory: () => Effect.never,
    waitForAny: () => Effect.die("not used"),
    query: () => Effect.succeed([]),
  });
  return { scanned, observed, scanner, provider, events };
};

test("returns nothing and reads nothing when no scanner is installed", async () => {
  // Given no UrlScanner in context.
  const { provider, events, observed } = harness();
  // When the app's URLs are scanned.
  const checks = await Effect.runPromise(
    scanAppUrls({ plan: planned, provider, services }).pipe(Effect.provideService(EventService, events)),
  );
  // Then there is no result to report.
  expect(checks).toBeUndefined();
  expect(observed).toEqual([]);
});

test("checks only the active host HTTP addresses, keyed by service and URL", async () => {
  // Given a running service with a publication, a TCP port, and a route, and a stopped sibling.
  const { scanner, provider, events, scanned } = harness();
  // When the app's URLs are scanned.
  const checks = await Effect.runPromise(
    scanAppUrls({ plan: planned, provider, services }).pipe(
      Effect.provideService(UrlScanner, scanner),
      Effect.provideService(EventService, events),
    ),
  );
  // Then the stopped service and the TCP port yield no check.
  expect(checks?.map(({ id, verdict }) => ({ id, verdict }))).toEqual(
    webIds.map((id) => ({ id, verdict: "ready" })),
  );
  expect(scanned).toEqual(["http://localhost:3000/", "https://web.test/"]);
});

test("scans only the ids a selection keeps", async () => {
  // Given a selection that keeps the route's check.
  const { scanner, provider, events, scanned } = harness();
  const offered: string[][] = [];
  // When the app's URLs are scanned through it.
  const checks = await Effect.runPromise(
    scanSelectedAppUrls({
      plan: planned,
      provider,
      services,
      select: (available) =>
        Effect.sync(() => {
          offered.push([...available]);
          return available.filter((id) => id.includes("web.test"));
        }),
    }).pipe(Effect.provideService(UrlScanner, scanner), Effect.provideService(EventService, events)),
  );
  // Then the selection saw every id in plan order and only the kept URL was probed.
  expect(offered).toEqual([webIds]);
  expect(checks?.map(({ id }) => id)).toEqual(["http:web:https://web.test/"]);
  expect(scanned).toEqual(["https://web.test/"]);
});

test.each([false, true])("an HTTP upgrade is ready with HTTP-only selection: %s", async (onlyHttp) => {
  const { provider, events } = harness();
  const httpRoute = { ...route, protocol: "http", port: 8080, url: "http://web.test:8080" } as const;
  const scanner = makeUrlScanner({
    http: HttpClient.make((request, url) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(
            null,
            url.protocol === "http:"
              ? { status: 302, headers: { location: "https://web.test:443/admin/" } }
              : { status: 500 },
          ),
        ),
      ),
    ),
  });
  const httpId = "http:web:http://web.test:8080/";

  const checks = await Effect.runPromise(
    scanSelectedAppUrls({
      plan: planned,
      provider,
      services: [{ name: "web", state: "running", connections: [], routes: [httpRoute, route] }],
      ...(onlyHttp ? { select: () => Effect.succeed([httpId]) } : {}),
    }).pipe(Effect.provideService(UrlScanner, scanner), Effect.provideService(EventService, events)),
  );

  expect(checks?.map(({ id, statusCode, verdict }) => ({ id, statusCode, verdict }))).toEqual([
    { id: httpId, statusCode: 302, verdict: "ready" },
    ...(onlyHttp
      ? []
      : [{ id: "http:web:https://web.test/", statusCode: 500, verdict: "app-error" as const }]),
  ]);
});

test("a failing selection fails the scan before any probe or listener read", async () => {
  // Given a selection that refuses.
  const { scanner, provider, events, scanned, observed } = harness();
  // When the app's URLs are scanned through it.
  const exit = await Effect.runPromiseExit(
    scanSelectedAppUrls({
      plan: planned,
      provider,
      services,
      select: () => Effect.fail("unknown id" as const),
    }).pipe(Effect.provideService(UrlScanner, scanner), Effect.provideService(EventService, events)),
  );
  // Then the caller's failure surfaces and nothing was requested.
  expect(exit).toEqual(Exit.fail("unknown id"));
  expect(scanned).toEqual([]);
  expect(observed).toEqual([]);
});

test("reads the listener through the provider for a routed 502", async () => {
  // Given the router answers 502 for the route while the server listens on loopback only.
  const { scanner, provider, events, observed } = harness((url) =>
    url === "https://web.test/" ? { verdict: "service-error", statusCode: 502 } : {},
  );
  // When the app's URLs are scanned.
  const checks = await Effect.runPromise(
    scanAppUrls({ plan: planned, provider, services }).pipe(
      Effect.provideService(UrlScanner, scanner),
      Effect.provideService(EventService, events),
    ),
  );
  // Then one listener read for that service explains the failure.
  expect(observed.map(({ app, service }) => ({ app, service }))).toEqual([
    { app: plan.id, service: web.name },
  ]);
  expect(checks?.find(({ url }) => url === "https://web.test/")).toMatchObject({
    verdict: "lando-error",
    cause: "upstream",
    listener: { state: "loopback-only" },
  });
});

test("a scan without a selection adds no failure to its caller's error channel", () => {
  type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
  const assertType = <T extends true>(value: T): T => value;
  // Given the entry start, selected start, and selected relaunch call.
  type ScanErrors = Effect.Error<ReturnType<typeof scanAppUrls>>;
  // Then it can fail with nothing, so callers keep their declared error unions.
  expect(assertType<Equal<ScanErrors, never>>(true)).toBe(true);
});

test("selecting one masked check id probes only that address and keeps its id", async () => {
  const { scanner, provider, events, scanned } = harness();
  const addresses = ["fixture-one", "fixture-two"].map((value) => `http://localhost:3000/?MY_TOKEN=${value}`);
  const input = {
    plan: planned,
    provider,
    services: [
      { name: "web", state: "running", routes: [], connections: addresses.map((url) => publication(url)) },
    ],
  } as const;
  const run = (only?: string) =>
    Effect.runPromise(
      scanSelectedAppUrls({
        ...input,
        select: (available) => Effect.succeed(only === undefined ? available : [only]),
      }).pipe(Effect.provideService(UrlScanner, scanner), Effect.provideService(EventService, events)),
    );
  const all = await run();
  const second = all?.[1]?.id;
  if (!second) throw new Error("Expected two masked checks");
  scanned.length = 0;
  const selected = await run(second);
  expect(scanned.length).toBe(1);
  expect(scanned).toEqual([`${addresses[1]}/`]);
  expect(selected?.map(({ id }) => id)).toEqual([second]);
  expect(all?.[0]?.id).not.toBe(second);
  expect(JSON.stringify(all)).not.toContain("fixture-");
});
