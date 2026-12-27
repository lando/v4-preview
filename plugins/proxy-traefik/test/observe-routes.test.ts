import { expect, test } from "bun:test";
import { ProviderId } from "@lando/sdk/schema";
import { Effect } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import { HttpClientError, TransportError } from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { makeTraefikRouterService } from "../src/proxy.ts";
import { acquisitionStateFile, defaultDomainFile } from "../src/proxy-paths.ts";
import {
  acquisition,
  app,
  demoRouterHttp,
  liveGraph,
  makeObserveFixture,
  route,
} from "./observe-routes-fixture.ts";
import { activeHelper } from "./port-acquisition-record-fixture.ts";

test("observes an owned live graph with one GET, independent of requested subset indices", async () => {
  const fixture = makeObserveFixture();
  const evidence = await Effect.runPromise(fixture.service.observeRoutes(app, [route]));
  expect(evidence).toEqual({
    configuredAuthorities: [
      { hostname: route.hostname, scheme: "http", port: 38080 },
      { hostname: route.hostname, scheme: "https", port: 38443 },
    ],
    observation: {
      status: "present",
      publications: [
        { route, authority: { hostname: route.hostname, scheme: "http", port: 38080 } },
        { route, authority: { hostname: route.hostname, scheme: "https", port: 38443 } },
      ],
    },
  });
  expect(fixture.requests).toEqual([
    { method: "GET", url: "http://traefik.example.test:38080/api/rawdata", host: undefined },
  ]);
  expect(fixture.mutations).toEqual([]);
});

test.each(
  [
    {},
    null,
    [],
    { routers: {} },
    { routers: [], services: {} },
    { routers: { bad: null }, services: {} },
    { routers: { [demoRouterHttp]: {} }, services: {} },
  ].map((payload) => ({ payload })),
)("does not call an invalid or absent graph known-empty (%j)", async ({ payload }) => {
  const fixture = makeObserveFixture(payload);
  const evidence = await Effect.runPromise(fixture.service.observeRoutes(app, [route]));
  expect(evidence.observation).toEqual({ status: "unknown" });
  expect(evidence.configuredAuthorities).toHaveLength(2);
  expect(fixture.mutations).toEqual([]);
});

test("reports missing only with a valid graph and proven ingress", async () => {
  const fixture = makeObserveFixture({ routers: {}, services: {} });
  const evidence = await Effect.runPromise(fixture.service.observeRoutes(app, [route]));
  expect(evidence.observation).toEqual({ status: "missing" });
  expect(fixture.mutations).toEqual([]);
});

test("retains configured addresses when the API is dead without leaking client errors", async () => {
  const fixture = makeObserveFixture();
  const service = makeTraefikRouterService({
    ...fixture.dependencies,
    httpClient: HttpClient.make((request) =>
      Effect.fail(
        new HttpClientError({
          reason: new TransportError({
            request,
            cause: "sensitive-client-canary",
            description: "sensitive-client-canary",
          }),
        }),
      ),
    ),
  });
  const evidence = await Effect.runPromise(service.observeRoutes(app, [route]));
  expect(evidence.observation).toEqual({ status: "unknown" });
  expect(evidence.configuredAuthorities).toHaveLength(2);
  expect(JSON.stringify(evidence)).not.toContain("sensitive-client-canary");
  expect(fixture.mutations).toEqual([]);
});

test.each(["not-json-sensitive-canary", '{"routers": "sensitive-api-canary"}'])(
  "contains no response bytes in malformed API evidence (%s)",
  async (body) => {
    const fixture = makeObserveFixture();
    const service = makeTraefikRouterService({
      ...fixture.dependencies,
      httpClient: HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(body, { headers: { "content-type": "application/json" } }),
          ),
        ),
      ),
    });
    const evidence = await Effect.runPromise(service.observeRoutes(app, [route]));
    expect(evidence.observation).toEqual({ status: "unknown" });
    expect(JSON.stringify(evidence)).not.toContain("canary");
    expect(fixture.mutations).toEqual([]);
  },
);

test("retains configured addresses when the API returns an error", async () => {
  const fixture = makeObserveFixture();
  const service = makeTraefikRouterService({
    ...fixture.dependencies,
    httpClient: HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, new Response("secret-error", { status: 503 }))),
    ),
  });
  const evidence = await Effect.runPromise(service.observeRoutes(app, [route]));
  expect(evidence.observation).toEqual({ status: "unknown" });
  expect(evidence.configuredAuthorities).toHaveLength(2);
  expect(JSON.stringify(evidence)).not.toContain("secret-error");
  expect(fixture.mutations).toEqual([]);
});

test("leaves port assignments pending when no acquisition is known", async () => {
  const fixture = makeObserveFixture();
  fixture.files.delete(acquisitionStateFile(fixture.paths));
  const evidence = await Effect.runPromise(fixture.service.observeRoutes(app, [route]));
  expect(evidence).toEqual({ configuredAuthorities: [], observation: { status: "unknown" } });
  expect(fixture.requests).toEqual([]);
  expect(fixture.mutations).toEqual([]);
});

test("does not trust a live-shaped API without owned published ingress", async () => {
  const fixture = makeObserveFixture();
  const service = makeTraefikRouterService({
    ...fixture.dependencies,
    globalApp: { ...fixture.dependencies.globalApp, ownedPublishPorts: () => Effect.succeed([]) },
  });
  const evidence = await Effect.runPromise(service.observeRoutes(app, [route]));
  expect(evidence.observation).toEqual({ status: "unknown" });
  expect(evidence.configuredAuthorities).toHaveLength(2);
  expect(fixture.requests).toEqual([]);
  expect(fixture.mutations).toEqual([]);
});

test.each(["linux", "darwin", "win32", "wsl"] as const)(
  "probes the loopback helper on %s despite a stale IPv6 fingerprint",
  async (platform) => {
    const fixture = makeObserveFixture();
    const paths = { ...fixture.paths, platform };
    fixture.files.set(defaultDomainFile(paths), "example.test");
    fixture.files.set(
      acquisitionStateFile(paths),
      JSON.stringify({
        ...acquisition,
        mode: "socket-helper",
        helperInstalled: true,
        socketsActive: true,
        httpPort: 80,
        httpsPort: 443,
        bindHttpPort: 38080,
        bindHttpsPort: 38443,
        fingerprint: { ...acquisition.fingerprint, bindAddress: "::" },
      }),
    );
    const service = makeTraefikRouterService({ ...fixture.dependencies, paths });
    const evidence = await Effect.runPromise(service.observeRoutes(app, [route]));
    expect(evidence.observation.status).toBe(platform === "win32" ? "unknown" : "present");
    expect(fixture.ownedRequests).toEqual([[38080, 38443]]);
    expect(fixture.requests[0]?.url).toBe("http://traefik.example.test/api/rawdata");
    expect(fixture.probes).toEqual([
      ["127.0.0.1", 80, "http"],
      ["127.0.0.1", 443, "https"],
    ]);
    expect(fixture.mutations).toEqual([]);
  },
);

test("retains configured ingress without claiming absence for an unproven scheme", async () => {
  const fixture = makeObserveFixture();
  const service = makeTraefikRouterService({
    ...fixture.dependencies,
    probeForward: (_host, _port, scheme) =>
      Effect.succeed({ kind: scheme === "http" ? "success" : "failure" }),
  });
  const evidence = await Effect.runPromise(service.observeRoutes(app, [route]));
  expect(evidence.observation).toEqual({ status: "unknown" });
  expect(evidence.configuredAuthorities).toHaveLength(2);
  expect(fixture.mutations).toEqual([]);
});

test("returns unknown rather than missing when all ingress probes fail", async () => {
  const fixture = makeObserveFixture(liveGraph());
  const service = makeTraefikRouterService({
    ...fixture.dependencies,
    probeForward: () => Effect.succeed({ kind: "failure" }),
  });
  const evidence = await Effect.runPromise(service.observeRoutes(app, [route]));
  expect(evidence.observation).toEqual({ status: "unknown" });
  expect(fixture.mutations).toEqual([]);
});

test("preview uses the observed pair only while startup can reuse it", async () => {
  const { service, requests, mutations, ownedRequests } = makeObserveFixture();
  const router = { httpPort: 38080, httpsPort: 38443 };
  const config = { defaultDomain: "example.test", router };
  for (const changed of [
    { router: { ...router, httpPort: 8888 } },
    { router: { ...router, bindAddress: "0.0.0.0" } },
    { routerPin: { httpsPort: 443 } },
  ]) {
    const result = await Effect.runPromise(service.observeRoutes(app, [route], { ...config, ...changed }));
    expect(result.observation.status).toBe("unknown");
  }
  expect(requests).toEqual([]);
  const result = await Effect.runPromise(service.observeRoutes(app, [route], config));
  expect(result.observation.status).toBe("present");
  expect(result.previewPortsStable).toBe(true);
  expect(ownedRequests).toEqual([[38080, 38443]]);
  expect(mutations).toEqual([]);
});

test("preview leaves fallback ports open when setup could activate an installed helper", async () => {
  const { files, paths, service, mutations } = makeObserveFixture();
  files.set(
    acquisitionStateFile(paths),
    JSON.stringify({
      ...acquisition,
      mode: "fallback",
      helperInstalled: true,
      fallbackReasons: { http: "permission-denied", https: "permission-denied" },
      fingerprint: { bindAddress: "127.0.0.1", http: [80, 38080], https: [443, 38443] },
    }),
  );
  const config = { defaultDomain: "example.test" };
  const observe = (portHelper: boolean) =>
    Effect.runPromise(service.observeRoutes(app, [route], { ...config, portHelper }));
  expect((await observe(true)).observation.status).toBe("unknown");
  expect((await observe(false)).observation.status).toBe("present");
  expect(mutations).toEqual([]);
});

test.each([false, true])(
  "live ingress alone cannot prove helper reuse with portHelper=%p",
  async (portHelper) => {
    const { files, paths, service, mutations } = makeObserveFixture();
    files.set(acquisitionStateFile(paths), JSON.stringify(activeHelper));
    const live = await Effect.runPromise(service.observeRoutes(app, [route]));
    expect(live.observation.status).toBe("present");
    const preview = await Effect.runPromise(
      service.observeRoutes(app, [route], { defaultDomain: "example.test", portHelper }),
    );
    expect(preview.observation.status).toBe("unknown");
    expect(mutations).toEqual([]);
  },
);

test("an HTTP-only preview still needs ownership of the HTTPS port to reuse the pair", async () => {
  const { dependencies, mutations } = makeObserveFixture();
  const service = makeTraefikRouterService({
    ...dependencies,
    globalApp: {
      ...dependencies.globalApp,
      observePublishPorts: (_, ports) =>
        Effect.succeed({ owned: ports, running: ports.filter((port) => port === acquisition.httpPort) }),
    },
  });
  const requested = [{ ...route, scheme: "http" as const }];
  const config = { defaultDomain: "example.test", router: { httpPort: 38080, httpsPort: 38443 } };
  const live = await Effect.runPromise(service.observeRoutes(app, requested));
  expect(live.observation.status).toBe("present");
  const preview = await Effect.runPromise(service.observeRoutes(app, requested, config));
  expect(preview.observation.status).toBe("unknown");
  expect(mutations).toEqual([]);
});

test("preview needs address-specific ownership even if legacy port checks succeed", async () => {
  const { dependencies, mutations } = makeObserveFixture();
  const { observePublishPorts: _unused, ...globalApp } = dependencies.globalApp;
  const service = makeTraefikRouterService({ ...dependencies, globalApp });
  const config = { defaultDomain: "example.test", router: { httpPort: 38080, httpsPort: 38443 } };
  const preview = await Effect.runPromise(service.observeRoutes(app, [route], config));
  expect(preview.observation.status).toBe("unknown");
  expect(mutations).toEqual([]);
});

test("preview checks recorded engine identity without preparing the provider", async () => {
  const { dependencies, files, paths, mutations, service } = makeObserveFixture();
  const engine = { providerId: ProviderId.make("docker"), fingerprint: "recorded" };
  files.set(acquisitionStateFile(paths), JSON.stringify({ ...acquisition, engine }));
  const config = { defaultDomain: "example.test", router: { httpPort: 38080, httpsPort: 38443 } };
  const unverified = await Effect.runPromise(service.observeRoutes(app, [route], config));
  expect(unverified.observation.status).toBe("unknown");
  const readyCalls: boolean[] = [];
  for (const fingerprint of ["changed", "recorded"]) {
    const router = makeTraefikRouterService({
      ...dependencies,
      globalApp: {
        ...dependencies.globalApp,
        publishEngine: ({ ready }) => {
          readyCalls.push(ready);
          return Effect.succeed({ ...engine, fingerprint, rootless: false });
        },
      },
    });
    const result = await Effect.runPromise(router.observeRoutes(app, [route], config));
    expect(result.observation.status).toBe(fingerprint === "recorded" ? "present" : "unknown");
  }
  expect(readyCalls).toEqual([false, false]);
  expect(mutations).toEqual([]);
});
