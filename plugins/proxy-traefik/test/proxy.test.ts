import { describe, expect, test } from "bun:test";
import { makeRedactionService } from "@lando/redaction/service";
import { AppPlacementError, FileNotFoundError, type GlobalAppError } from "@lando/sdk/errors";
import { AbsolutePath, ServiceName } from "@lando/sdk/schema";
import { makeTestCertificateAuthority, makeTestPrivilegeService } from "@lando/sdk/test";
import { Cause, Effect, Exit, Option, Schema } from "effect";
import { renderTraefikDiagnosticHtml } from "../src/diagnostics.ts";
import type { SchemeProbe } from "../src/port-acquisition.ts";
import { makeTraefikRouterService, renderTraefikDynamicConfig } from "../src/proxy.ts";
import { persistedAuthorities } from "../src/routing.ts";
import { makeApplyRuntime } from "./apply-runtime-fixture.ts";
import { makeAckStore } from "./observe-routes-fixture.ts";
import { observeFixtureTlsPeer, realCertificateAuthority } from "./real-certificate-authority.ts";
import { routeFileBasename, routeMetadataLine, routeObjectName, routeOwner } from "./route-owner-fixture.ts";

const app = routeOwner("demo");
const fallbackPath = "/lando/global/proxy-traefik/dynamic/fallback.yml";
const fallback = { rule: 'PathPrefix("/")', priority: 1, service: "traefik-diagnostics" };
const fallbackConfig = {
  http: {
    routers: {
      "lando-fallback-http": { ...fallback, entryPoints: ["web", "web-published"] },
      "lando-fallback-https": { ...fallback, entryPoints: ["websecure", "websecure-published"], tls: {} },
    },
    services: {
      "traefik-diagnostics": {
        loadBalancer: { servers: [{ url: "http://traefik-diagnostics.global.internal:8080" }] },
      },
    },
  },
};
const routes = [
  {
    hostname: "api.demo.lndo.site",
    priority: 3,
    scheme: "https" as const,
    service: ServiceName.make("api"),
    pathPrefix: "/v1",
    backend: { service: ServiceName.make("api"), protocol: "https" as const, port: 9443 },
  },
  {
    hostname: "web.demo.lndo.site",
    priority: 2,
    scheme: "http" as const,
    service: ServiceName.make("web"),
    backend: { service: ServiceName.make("web"), protocol: "http" as const, port: 8088 },
  },
];

const highPortOverride: { readonly http: SchemeProbe; readonly https: SchemeProbe } = {
  http: { bind: { kind: "other-error", code: "ECONNREFUSED" }, forward: { kind: "failure" } },
  https: { bind: { kind: "other-error", code: "ECONNREFUSED" }, forward: { kind: "failure" } },
};

const unusedRunner = {
  run: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
  stream: () => {
    throw new Error("stream is unused");
  },
  streamWithExit: () => {
    throw new Error("streamWithExit is unused");
  },
};

const unusedPrivilege = makeTestPrivilegeService({
  elevate: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
});

type WatcherDependencies = {
  readonly readTraefikState?: () => Effect.Effect<"running" | "stopped" | "unknown", unknown>;
  readonly ensureProviderReady?: Effect.Effect<void, GlobalAppError | AppPlacementError>;
  readonly readTraefikLogs?: () => Effect.Effect<
    { readonly providerId: string; readonly text: string },
    unknown
  >;
  readonly redactDiagnostic?: (text: string) => string;
};

const makeHarness = (
  failingPathSuffix?: string,
  watcherDependencies: WatcherDependencies = {},
  platform: "linux" | "win32" | "wsl" = "linux",
) => {
  let failRestart = false;
  const ensured: Array<ReadonlyArray<string>> = [];
  const restarted: string[] = [];
  let running = false;
  const files = new Map<string, string>();
  const runtime = makeApplyRuntime(files);
  const stateStore = makeAckStore([]);
  const socketProxy = {
    userDataRoot: "/lando",
    user: "test",
    hasHostSystemd: () => false,
    exists: () => Effect.succeed(false),
    readText: () => Effect.fail(new Error("missing")),
    processRunner: unusedRunner,
    privilege: unusedPrivilege,
    classifyOverride: highPortOverride,
  };
  const service = makeTraefikRouterService({
    httpClient: runtime.httpClient,
    ...watcherDependencies,
    readTraefikState: watcherDependencies.readTraefikState ?? (() => Effect.succeed("running")),
    probeForward: () => Effect.succeed({ kind: "success" }),
    certificateAuthority: realCertificateAuthority,
    observeTlsPeer: observeFixtureTlsPeer(files),
    fileSystem: {
      mkdir: () => Effect.void,
      writeAtomic: (path, content) =>
        failingPathSuffix !== undefined && path.endsWith(failingPathSuffix)
          ? Effect.fail(new Error("injected atomic replacement failure"))
          : Effect.sync(() => void files.set(path, String(content))),
      writeSecretAtomic: (path, content) => Effect.sync(() => void files.set(path, String(content))),
      remove: (path) => Effect.sync(() => void files.delete(path)),
      exists: (path) =>
        Effect.succeed(files.has(path) || path.endsWith("/dynamic") || path.endsWith("/certs")),
      readDir: (path) =>
        Effect.succeed(
          [...files.keys()]
            .filter((file) => file.startsWith(`${path}/`))
            .map((file) => file.slice(path.length + 1)),
        ),
      readText: (path) => {
        if (files.has(path)) {
          return Effect.succeed(files.get(path) ?? "");
        }
        if (path.startsWith("/tmp/test-certs/")) {
          return Effect.succeed("test pem");
        }
        return Effect.fail(new FileNotFoundError({ message: "removed", path }));
      },
    },
    paths: { platform, globalAppRoot: "/lando/global" },
    globalApp: {
      ownedPublishPorts: runtime.ownedPublishPorts,
      ensureProviderReady: watcherDependencies.ensureProviderReady ?? Effect.void,
      restartRunningService: Effect.fnUntraced(function* (service) {
        if (!running) return false;
        if (failRestart) return yield* Effect.fail(new Error("injected Traefik restart failure"));
        restarted.push(String(service));
        return true;
      }),
      ensureRunning: (services) =>
        Effect.sync(() => {
          running = true;
          ensured.push(services);
          const endpoints = ["http://127.0.0.1:38080", "https://127.0.0.1:38443"];
          return [{ name: "traefik", state: "running", endpoints }];
        }),
    },
    socketProxy,
    stateStore,
  });
  const makePersistedService = (watcherDependencies: WatcherDependencies = {}) =>
    makeTraefikRouterService({
      httpClient: runtime.httpClient,
      ...watcherDependencies,
      readTraefikState: watcherDependencies.readTraefikState ?? (() => Effect.succeed("running")),
      probeForward: () => Effect.succeed({ kind: "success" }),
      certificateAuthority: realCertificateAuthority,
      observeTlsPeer: observeFixtureTlsPeer(files),
      fileSystem: {
        mkdir: () => Effect.void,
        writeAtomic: (path, content) => Effect.sync(() => void files.set(path, String(content))),
        writeSecretAtomic: (path, content) => Effect.sync(() => void files.set(path, String(content))),
        remove: (path) => Effect.sync(() => void files.delete(path)),
        exists: (path) =>
          Effect.succeed(files.has(path) || path.endsWith("/dynamic") || path.endsWith("/certs")),
        readDir: (path) =>
          Effect.succeed(
            [...files.keys()]
              .filter((file) => file.startsWith(`${path}/`))
              .map((file) => file.slice(path.length + 1)),
          ),
        readText: (path) => Effect.succeed(files.get(path) ?? ""),
      },
      paths: { platform, globalAppRoot: "/lando/global" },
      globalApp: {
        ownedPublishPorts: runtime.ownedPublishPorts,
        ensureRunning: () => Effect.succeed([]),
        restartRunningService: (service) =>
          Effect.sync(() => {
            restarted.push(String(service));
            return true;
          }),
      },
      stateStore,
    });
  return {
    ensured,
    files,
    makePersistedService,
    restarted,
    service,
    setFailRestart: (value: boolean) => {
      failRestart = value;
    },
  };
};

describe("Traefik RouterService", () => {
  test.each(["prepare", "setup"] as const)(
    "%s rejects placement mismatch before acquiring ports on Linux",
    async (method) => {
      const error = new AppPlacementError({
        app: { kind: "global", id: "global", root: AbsolutePath.make("/tmp/global") },
        desiredProviderId: "docker",
        realizedProviderId: "lando",
        message: "Placement mismatch",
        remediation: "Destroy the old global app before retrying.",
      });
      const harness = makeHarness(undefined, {
        ensureProviderReady: Effect.fail(error),
      });
      const operation = harness.service[method];
      if (operation === undefined) throw new Error("router operation missing");
      const result = await Effect.runPromise(
        Effect.scoped(operation({ defaultDomain: "lndo.site" })).pipe(Effect.result),
      );
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "AppPlacementError", remediation: error.remediation },
      });
      expect(harness.files.size).toBe(0);
    },
  );
  test("renders resolved HTTPS and named non-80 backends", () => {
    const config = Bun.YAML.parse(renderTraefikDynamicConfig(routes, app));
    const api = routeObjectName(app, 0);
    expect(config).toHaveProperty(`http.services.${api}.loadBalancer.servers`, [
      { url: "https://api.demo.internal:9443" },
    ]);
    expect(config).toHaveProperty(`http.services.${routeObjectName(app, 1)}.loadBalancer.servers`, [
      { url: "http://web.demo.internal:8088" },
    ]);
    expect(config).toHaveProperty(
      `http.routers.${api}-https.rule`,
      'Host("api.demo.lndo.site") && PathPrefix("/v1")',
    );
    expect(config).toHaveProperty(`http.routers.${api}-https.tls`, {});
  });

  test("dials an explicit backend host when the route cannot use .internal DNS", () => {
    const shop = routeOwner("shop");
    const rendered = renderTraefikDynamicConfig(
      [
        {
          hostname: "web.shop.lndo.site",
          priority: 2,
          scheme: "https" as const,
          service: ServiceName.make("web"),
          backend: {
            service: ServiceName.make("web"),
            protocol: "http" as const,
            port: 32768,
            host: "host.lando.internal",
          },
        },
      ],
      shop,
    );

    expect(Bun.YAML.parse(rendered)).toHaveProperty(
      `http.services.${routeObjectName(shop, 0)}.loadBalancer.servers`,
      [{ url: "http://host.lando.internal:32768" }],
    );
  });

  test("namespaces routers and services by app", () => {
    const otherApp = routeOwner("other");
    const Objects = Schema.Record(Schema.String, Schema.Unknown);
    const Config = Schema.Struct({
      http: Schema.Struct({ routers: Objects, services: Objects, middlewares: Objects }),
    });
    const objectNames = (owner: typeof app) =>
      Object.values(
        Schema.decodeUnknownSync(Config)(Bun.YAML.parse(renderTraefikDynamicConfig(routes, owner))).http,
      ).flatMap(Object.keys);

    const demoNames = new Set(objectNames(app));
    const otherNames = objectNames(otherApp);

    expect(otherNames.every((name) => !demoNames.has(name))).toBe(true);
  });

  test("setup publishes separate lowest-priority HTTP and HTTPS fallbacks with in-service diagnostic assets", async () => {
    const harness = makeHarness();

    await Effect.runPromise(Effect.scoped(harness.service.setup({ defaultDomain: "lndo.site" })));

    expect([...harness.files.keys()].some((path) => path.includes("/diagnostic/"))).toBe(false);
    expect(Bun.YAML.parse(harness.files.get(fallbackPath) ?? "")).toEqual(fallbackConfig);
    expect(harness.ensured).toEqual([["traefik", "traefik-diagnostics"]]);
  });

  test("diagnostic page is private and offers actionable recovery commands", async () => {
    const html = renderTraefikDiagnosticHtml();
    expect(html).toContain("lando start");
    expect(html).toContain("lando info");
    expect(html).toContain("lando doctor");
    expect(html).not.toContain("$host");
    expect(html).not.toContain("$http_host");
    expect(html).not.toContain("/home/");
  });

  test("prepare carries custom domain and router ports into the first route application", async () => {
    const harness = makeHarness();

    const prepare = harness.service.prepare;
    if (prepare === undefined) throw new Error("Traefik prepare is unavailable");
    await Effect.runPromise(
      prepare({
        defaultDomain: "example.test",
        router: { httpFallbacks: [19080], httpsFallbacks: [19443] },
      }),
    );
    const applied = await Effect.runPromise(harness.service.applyRoutes(routes, app));

    expect(applied.authorities.map(({ port }) => port)).toEqual([19443, 19080]);
    expect([...harness.files.keys()]).toContain(
      "/lando/global/proxy-traefik/dynamic/certs/default-example.test.crt",
    );
    expect(harness.ensured).toEqual([["traefik", "traefik-diagnostics"]]);
  });

  test("apply reports selected external authorities and atomically replaces stale routes", async () => {
    const harness = makeHarness();
    await Effect.runPromise(Effect.scoped(harness.service.setup({ defaultDomain: "lndo.site" })));

    const first = await Effect.runPromise(harness.service.applyRoutes(routes, app));
    const second = await Effect.runPromise(harness.service.applyRoutes(routes.slice(1), app));

    expect(first.authorities).toEqual([
      { scheme: "https", hostname: "api.demo.lndo.site", port: 8443 },
      { scheme: "http", hostname: "web.demo.lndo.site", port: 8080 },
    ]);
    expect(second.appliedRoutes).toHaveLength(1);
    const file = `/lando/global/proxy-traefik/dynamic/${routeFileBasename(app)}`;
    expect(persistedAuthorities(harness.files.get(file) ?? "", { http: 8080, https: 8443 })).toEqual([
      { scheme: "http", hostname: "web.demo.lndo.site", port: 8080 },
    ]);
    expect(Bun.YAML.parse(harness.files.get(fallbackPath) ?? "")).toEqual(fallbackConfig);
  });

  test("uses acquisition decision ports for live and persisted authorities", async () => {
    const harness = makeHarness();
    await Effect.runPromise(Effect.scoped(harness.service.setup({ defaultDomain: "lndo.site" })));

    const applied = await Effect.runPromise(harness.service.applyRoutes(routes, app));
    const freshService = harness.makePersistedService();

    const status = await Effect.runPromise(freshService.status);

    expect(applied.authorities.map(({ port }) => port)).toEqual([8443, 8080]);
    expect(status.state).toBe("running");
    expect(status.ports).toEqual({ http: 8080, https: 8443 });
    expect(status.authorities.map(({ port }) => port)).toEqual([8443, 8080]);
  });

  const routingStatePath = "/lando/global/proxy-traefik/dynamic/.lando-routing-state";
  const routingState = "http://127.0.0.1:8080\nhttps://127.0.0.1:8443";

  test("reports running listen ports even before any app routes exist", async () => {
    const harness = makeHarness();
    harness.files.set(routingStatePath, routingState);
    expect(await Effect.runPromise(harness.makePersistedService().status)).toEqual({
      state: "running",
      ports: { http: 8080, https: 8443 },
      authorities: [],
      configuredApps: [],
    });
  });

  test("omits listen ports once the routing state is removed", async () => {
    const harness = makeHarness();
    harness.files.set(routingStatePath, routingState);
    harness.files.delete(routingStatePath);
    const stopped = await Effect.runPromise(harness.makePersistedService().status);
    expect(stopped.state).toBe("stopped");
    expect("ports" in stopped).toBe(false);
  });

  test("stop durably disables routing and clears configured apps while Traefik is still running", async () => {
    const harness = makeHarness();
    await Effect.runPromise(Effect.scoped(harness.service.setup({ defaultDomain: "lndo.site" })));
    await Effect.runPromise(harness.service.applyRoutes(routes, app));

    await Effect.runPromise(harness.service.stop);
    const fresh = harness.makePersistedService();

    expect(await Effect.runPromise(fresh.status)).toEqual({
      state: "stopped",
      authorities: [],
      configuredApps: [],
    });
    expect(harness.files.has("/lando/global/proxy-traefik/dynamic/fallback.yml")).toBe(false);
    expect(harness.files.has("/lando/global/proxy-traefik/diagnostic/nginx.conf")).toBe(false);
  });

  test("status skips route files removed after the directory snapshot", async () => {
    const service = makeTraefikRouterService({
      certificateAuthority: makeTestCertificateAuthority(),
      stateStore: makeAckStore([]),
      fileSystem: {
        mkdir: () => Effect.void,
        writeAtomic: () => Effect.void,
        writeSecretAtomic: () => Effect.void,
        remove: () => Effect.void,
        exists: (path) => Effect.succeed(path.endsWith("/dynamic")),
        readDir: () => Effect.succeed(["routes-removed.yml"]),
        readText: (path) => Effect.fail(new FileNotFoundError({ message: "removed", path })),
      },
      paths: { platform: "linux", globalAppRoot: "/lando/global" },
      globalApp: { ensureRunning: () => Effect.succeed([]) },
    });

    expect(await Effect.runPromise(service.status)).toEqual({
      state: "stopped",
      authorities: [],
      configuredApps: [],
    });
  });

  test("an atomic replacement failure leaves the prior route file untouched", async () => {
    const harness = makeHarness(routeFileBasename(app));
    await Effect.runPromise(Effect.scoped(harness.service.setup({ defaultDomain: "lndo.site" })));
    const path = `/lando/global/proxy-traefik/dynamic/${routeFileBasename(app)}`;
    const previous = `${routeMetadataLine(app)}\nprevious`;
    harness.files.set(path, previous);

    const result = await Effect.runPromise(harness.service.applyRoutes(routes, app).pipe(Effect.result));

    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "ProxyApplyError", cause: { message: "injected atomic replacement failure" } },
    });
    expect(harness.files.get(path)).toBe(previous);
  });

  test("an atomic fallback replacement failure leaves the prior config untouched", async () => {
    const harness = makeHarness("fallback.yml");
    const path = "/lando/global/proxy-traefik/dynamic/fallback.yml";
    harness.files.set(path, "previous");

    const exit = await Effect.runPromiseExit(
      Effect.scoped(harness.service.setup({ defaultDomain: "lndo.site" })),
    );

    expect(exit._tag).toBe("Failure");
    expect(harness.files.get(path)).toBe("previous");
    expect(harness.ensured).toEqual([["traefik", "traefik-diagnostics"]]);
  });

  test("reloads running Windows Traefik only when routes change, including removal", async () => {
    const harness = makeHarness(undefined, {}, "win32");
    await Effect.runPromise(Effect.scoped(harness.service.setup({ defaultDomain: "lndo.site" })));

    await Effect.runPromise(harness.service.applyRoutes(routes, app));
    await Effect.runPromise(harness.service.applyRoutes(routes, app));
    expect(harness.restarted).toEqual(["traefik"]);

    await Effect.runPromise(harness.service.applyRoutes(routes.slice(1), app));
    await Effect.runPromise(harness.service.removeRoutes(app));
    await Effect.runPromise(harness.service.removeRoutes(app));
    expect(harness.restarted).toEqual(["traefik", "traefik", "traefik"]);
  });

  test("reuses a durable acknowledged HTTP route with persisted authorities across fresh Windows service instances", async () => {
    const harness = makeHarness(undefined, {}, "win32");
    await Effect.runPromise(Effect.scoped(harness.service.setup({ defaultDomain: "lndo.site" })));
    const httpRoutes = routes.slice(1);

    await Effect.runPromise(harness.service.applyRoutes(httpRoutes, app));
    const fresh = harness.makePersistedService();
    const applied = await Effect.runPromise(fresh.applyRoutes(httpRoutes, app));

    expect(harness.restarted).toEqual(["traefik"]);
    expect(applied.authorities.map(({ port }) => port)).toEqual([8080]);
  });

  test("does not trust an acknowledgement after route bytes change", async () => {
    const harness = makeHarness(undefined, {}, "win32");
    await Effect.runPromise(Effect.scoped(harness.service.setup({ defaultDomain: "lndo.site" })));
    const httpRoutes = routes.slice(1);
    await Effect.runPromise(harness.service.applyRoutes(httpRoutes, app));
    const routePath = [...harness.files.keys()].find((path) => path.endsWith(routeFileBasename(app)));
    if (routePath === undefined) throw new Error("route fixture missing");
    harness.files.set(routePath, `${routeMetadataLine(app)}\nstale route bytes`);

    await Effect.runPromise(harness.makePersistedService().applyRoutes(httpRoutes, app));

    expect(harness.restarted).toEqual(["traefik", "traefik"]);
  });

  test("reloads Windows Traefik when only the dashboard domain changes", async () => {
    // Given
    const harness = makeHarness(undefined, {}, "win32");
    await Effect.runPromise(Effect.scoped(harness.service.setup({ defaultDomain: "lndo.site" })));
    const httpRoutes = routes.slice(1);
    await Effect.runPromise(harness.service.applyRoutes(httpRoutes, app));

    // When
    await Effect.runPromise(
      Effect.scoped(harness.makePersistedService().setup({ defaultDomain: "lndo.test" })),
    );
    await Effect.runPromise(harness.makePersistedService().applyRoutes(httpRoutes, app));

    // Then
    expect(harness.restarted).toEqual(["traefik", "traefik"]);
  });

  test("does not acknowledge a failed Windows reload and retries unchanged persisted routes", async () => {
    const harness = makeHarness(undefined, {}, "win32");
    await Effect.runPromise(Effect.scoped(harness.service.setup({ defaultDomain: "lndo.site" })));
    harness.setFailRestart(true);
    const httpRoutes = routes.slice(1);

    const first = await Effect.runPromiseExit(harness.service.applyRoutes(httpRoutes, app));
    expect(first._tag).toBe("Failure");
    expect(harness.restarted).toEqual([]);

    harness.setFailRestart(false);
    await Effect.runPromise(harness.makePersistedService().applyRoutes(httpRoutes, app));
    expect(harness.restarted).toEqual(["traefik"]);
  });

  test("rejects application before Windows ingress has been acquired", async () => {
    const harness = makeHarness(undefined, {}, "win32");

    const result = await Effect.runPromise(harness.service.applyRoutes(routes, app).pipe(Effect.result));

    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ProxyApplyError" } });
    expect(harness.files.size).toBe(0);
    expect(harness.restarted).toEqual([]);
  });

  test("keeps Linux route updates on file-provider watch without restarting Traefik", async () => {
    const harness = makeHarness();
    await Effect.runPromise(Effect.scoped(harness.service.setup({ defaultDomain: "lndo.site" })));

    await Effect.runPromise(harness.service.applyRoutes(routes, app));
    await Effect.runPromise(harness.service.removeRoutes(app));

    expect(harness.restarted).toEqual([]);
  });

  test("removeRoutes is idempotent", async () => {
    const harness = makeHarness();
    await Effect.runPromise(Effect.scoped(harness.service.setup({ defaultDomain: "lndo.site" })));
    await Effect.runPromise(harness.service.applyRoutes(routes, app));

    await Effect.runPromise(harness.service.removeRoutes(app));
    await Effect.runPromise(harness.service.removeRoutes(app));

    expect(harness.files.has(`/lando/global/proxy-traefik/dynamic/${routeFileBasename(app)}`)).toBe(false);
    expect(harness.files.has("/lando/global/proxy-traefik/dynamic/fallback.yml")).toBe(true);
    expect([...harness.files.keys()].some((path) => path.includes("/diagnostic/"))).toBe(false);
  });
});

describe("watcher diagnostics", () => {
  const recordPath = "/lando/global/proxy-traefik/watcher-diagnostic.json";
  const markerPath = "/lando/global/proxy-traefik/dynamic/.lando-routing-state";
  const failureText =
    'level=error msg="Cannot start the provider *file.Provider" error="error adding file watcher for /etc/traefik/dynamic: no space left on device"';
  const readFailure = () => Effect.succeed({ providerId: "lando", text: failureText });
  const failureClasses = Schema.Literals(["inotify-limit", "disk", "permission", "other"]);
  const previousRecord = JSON.stringify({
    version: 1,
    providerId: "lando",
    failureClass: "inotify-limit",
    observedAt: "2026-09-01T00:00:00.000Z",
    watcherHost: "lando VM",
    detail: "Previous file watcher failure",
  });
  const diagnosticRecord = Schema.Struct({
    version: Schema.Literal(1),
    providerId: Schema.Literal("lando"),
    failureClass: failureClasses,
    observedAt: Schema.String,
    watcherHost: Schema.String,
    detail: Schema.String,
  });
  const watcherFailure = (exit: Exit.Exit<unknown, unknown>) => {
    expect(exit._tag).toBe("Failure");
    const failure = Exit.match(exit, {
      onFailure: (cause) => Option.getOrUndefined(Cause.findErrorOption(cause)),
      onSuccess: () => undefined,
    });
    expect(failure).toMatchObject({ _tag: "RouterWatcherError" });
    return Schema.decodeUnknownSync(
      Schema.Struct({
        _tag: Schema.Literal("RouterWatcherError"),
        failureClass: failureClasses,
        message: Schema.String,
        proxyId: Schema.Literal("traefik"),
        watcherHost: Schema.Trimmed.check(Schema.isNonEmpty()),
        detail: Schema.Trimmed.check(Schema.isNonEmpty()),
        remediation: Schema.Trimmed.check(Schema.isNonEmpty()),
      }),
    )(failure);
  };
  const readRecord = (files: ReadonlyMap<string, string>) => {
    const content = files.get(recordPath);
    expect(content).toBeDefined();
    const parsed: unknown = JSON.parse(content ?? "null");
    return Schema.decodeUnknownSync(diagnosticRecord)(parsed);
  };

  test("fails setup with a tagged diagnostic when inotify watches are exhausted", async () => {
    // Given
    const harness = makeHarness(undefined, { readTraefikLogs: readFailure });
    // When
    const exit = await Effect.runPromiseExit(
      Effect.scoped(harness.service.setup({ defaultDomain: "lndo.site" })),
    );
    // Then
    const failure = watcherFailure(exit);
    expect(failure.failureClass).toBe("inotify-limit");
    expect(failure.proxyId).toBe("traefik");
    expect(harness.files.has(fallbackPath)).toBe(false);
    expect(harness.files.has(markerPath)).toBe(false);
  });

  test("WSL router failure points to watchers across distributions sharing the kernel", async () => {
    const harness = makeHarness(undefined, { readTraefikLogs: readFailure }, "wsl");
    const exit = await Effect.runPromiseExit(
      Effect.scoped(harness.service.setup({ defaultDomain: "lndo.site" })),
    );
    const failure = watcherFailure(exit);
    expect(failure.message).toBe(
      "The Traefik router could not watch its route files on WSL: inotify or file-descriptor resources could not be allocated.",
    );
    expect(failure.remediation).toContain("WSL 2 distributions share one kernel");
    expect(failure.remediation).toContain("same user");
    expect(failure.remediation).toContain("across all distributions");
    expect(failure.remediation).toContain("editors and sync tools");
    expect(failure.remediation).toContain(
      "cat /proc/sys/fs/inotify/max_user_watches /proc/sys/fs/inotify/max_user_instances",
    );
    expect(failure.remediation).toContain("do not show current usage");
    expect(failure.remediation).not.toMatch(/sysctl\s+fs\.|524288/u);
    expect(failure.remediation.match(/lando global:restart/gu)).toHaveLength(1);
    expect(failure.remediation.indexOf("lando global:restart")).toBeLessThan(
      failure.remediation.indexOf("sysctl"),
    );
    expect(failure.remediation).toContain("shared WSL kernel");
    expect(failure.remediation).toContain("Lando never changes sysctl for you.");
    expect(readRecord(harness.files)).toMatchObject({ watcherHost: "WSL", failureClass: "inotify-limit" });
  });

  test.each([
    ["inotify-limit", "no space left on device", /inotify/u],
    ["permission", "permission denied", /access|denied/u],
    ["disk", "input/output error", /filesystem/u],
    ["other", "exec format error", /watcher/u],
  ] as const)(
    "describes a %s failure in a sentence and persists plain-text evidence",
    async (failureClass, reason, summary) => {
      const detail = `ERR Cannot start the provider *file.Provider error="error adding file watcher: ${reason}"`;
      const harness = makeHarness(undefined, {
        readTraefikLogs: () => Effect.succeed({ providerId: "lando", text: `\u001b[31m${detail}\u001b[0m` }),
      });

      const exit = await Effect.runPromiseExit(
        Effect.scoped(harness.service.setup({ defaultDomain: "lndo.site" })),
      );

      const failure = watcherFailure(exit);
      expect(failure).toMatchObject({ failureClass, detail });
      expect(failure.message).toMatch(/^[A-Z].+\.$/u);
      expect(failure.message).toMatch(summary);
      expect(failure.message).toContain(failure.watcherHost);
      expect(failure.message).not.toContain(failureClass);
      expect(failure.message).not.toContain("\u001b");
      expect(readRecord(harness.files)).toMatchObject({
        version: 1,
        providerId: "lando",
        observedAt: expect.any(String),
        watcherHost: failure.watcherHost,
        failureClass,
        detail,
      });
    },
  );

  test("keeps the routing marker when the running router's file watcher fails", async () => {
    // Given
    const harness = makeHarness(undefined, { readTraefikLogs: readFailure });
    harness.files.set(markerPath, "http://127.0.0.1:8080\nhttps://127.0.0.1:8443");
    // When
    const exit = await Effect.runPromiseExit(
      Effect.scoped(harness.service.setup({ defaultDomain: "lndo.site" })),
    );
    // Then: doctor has a separate diagnostic; the marker still names the same pair.
    expect(watcherFailure(exit).failureClass).toBe("inotify-limit");
    expect(harness.files.get(markerPath)).toBe("http://127.0.0.1:8080\nhttps://127.0.0.1:8443");
  });

  test("clears prior evidence and enables routing when logs are healthy", async () => {
    // Given
    const harness = makeHarness(undefined, {
      readTraefikLogs: () =>
        Effect.succeed({ providerId: "lando", text: 'level=info msg="Configuration loaded from flags."' }),
    });
    harness.files.set(recordPath, previousRecord);
    // When
    await Effect.runPromise(Effect.scoped(harness.service.setup({ defaultDomain: "lndo.site" })));
    // Then
    expect(harness.files.has(recordPath)).toBe(false);
    expect(harness.files.has(markerPath)).toBe(true);
  });

  test("preserves evidence when no log reader is supplied", async () => {
    // Given: this preserves today's behavior when the provider cannot supply logs.
    const harness = makeHarness();
    harness.files.set(recordPath, previousRecord);
    // When
    await Effect.runPromise(Effect.scoped(harness.service.setup({ defaultDomain: "lndo.site" })));
    // Then
    expect(harness.files.get(recordPath)).toBe(previousRecord);
  });

  test("preserves evidence without failing start or retrying when logs are unreadable", async () => {
    // Given
    let reads = 0;
    const harness = makeHarness(undefined, {
      readTraefikLogs: () => {
        reads += 1;
        return Effect.fail(new Error("boom"));
      },
    });
    harness.files.set(recordPath, previousRecord);
    // When
    await Effect.runPromise(Effect.scoped(harness.service.setup({ defaultDomain: "lndo.site" })));
    // Then: an unreadable stream must never clear evidence or fail a start.
    expect(harness.files.get(recordPath)).toBe(previousRecord);
    expect(reads).toBe(1);
  });

  test("clears prior evidence and restores routing when startup revalidation sees healthy logs", async () => {
    // Given: acquisition is persisted, but a previous watcher failure disabled routing.
    const harness = makeHarness(undefined, {
      readTraefikLogs: () =>
        Effect.succeed({ providerId: "lando", text: 'level=info msg="Configuration loaded from flags."' }),
    });
    await Effect.runPromise(Effect.scoped(harness.service.setup({ defaultDomain: "lndo.site" })));
    harness.files.set(recordPath, previousRecord);
    harness.files.delete(markerPath);
    harness.files.delete(fallbackPath);
    // When
    await Effect.runPromise(harness.service.revalidateStartup);
    // Then
    expect(harness.files.has(recordPath)).toBe(false);
    expect(harness.files.has(markerPath)).toBe(true);
    expect(harness.files.get(markerPath)).toBe("http://127.0.0.1:8080\nhttps://127.0.0.1:8443");
    expect(Bun.YAML.parse(harness.files.get(fallbackPath) ?? "")).toEqual(fallbackConfig);
  });

  test("refreshes prior evidence when startup revalidation sees the same watcher failure", async () => {
    // Given
    const harness = makeHarness(undefined, { readTraefikLogs: readFailure });
    harness.files.set(recordPath, previousRecord);
    const previous = readRecord(harness.files);
    // When
    const exit = await Effect.runPromiseExit(harness.service.revalidateStartup);
    // Then
    const failure = watcherFailure(exit);
    expect(failure.failureClass).toBe("inotify-limit");
    const record = readRecord(harness.files);
    expect(record.failureClass).toBe("inotify-limit");
    expect(Date.parse(record.observedAt)).toBeGreaterThan(Date.parse(previous.observedAt));
  });

  test("preserves evidence when startup revalidation has no log reader", async () => {
    // Given
    const harness = makeHarness();
    harness.files.set(recordPath, previousRecord);
    // When
    await Effect.runPromise(harness.service.revalidateStartup);
    // Then
    expect(harness.files.get(recordPath)).toBe(previousRecord);
  });

  test("preserves evidence when startup revalidation cannot read logs", async () => {
    // Given
    const harness = makeHarness(undefined, {
      readTraefikLogs: () => Effect.fail(new Error("logs unavailable")),
    });
    harness.files.set(recordPath, previousRecord);
    // When
    await Effect.runPromise(harness.service.revalidateStartup);
    // Then
    expect(harness.files.get(recordPath)).toBe(previousRecord);
  });

  test("restores persisted advertised ports when a fresh service revalidates startup", async () => {
    // Given: only the shared filesystem carries the first service's acquisition decision.
    const harness = makeHarness();
    await Effect.runPromise(Effect.scoped(harness.service.setup({ defaultDomain: "lndo.site" })));
    const advertised = harness.files.get(markerPath) ?? "";
    expect(advertised).toMatch(/^http:\/\/127\.0\.0\.1:\d+\nhttps:\/\/127\.0\.0\.1:\d+$/u);
    const advertisedPorts = advertised.split("\n").map((endpoint) => new URL(endpoint).port);
    harness.files.delete(markerPath);
    harness.files.delete(fallbackPath);
    const freshService = harness.makePersistedService({
      readTraefikLogs: () =>
        Effect.succeed({ providerId: "lando", text: 'level=info msg="Configuration loaded from flags."' }),
    });
    // When
    await Effect.runPromise(freshService.revalidateStartup);
    // Then
    const restored = harness.files.get(markerPath) ?? "";
    expect(restored).toBe(advertised);
    expect(restored.split("\n").map((endpoint) => new URL(endpoint).port)).toEqual(advertisedPorts);
  });

  test("redacts pattern-matched secrets from the failure and persisted detail", async () => {
    // Given: the secrets profile masks TOKEN assignments without seeded values.
    const secret = "watcher-test-credential-123456";
    const harness = makeHarness(undefined, {
      readTraefikLogs: () => Effect.succeed({ providerId: "lando", text: `${failureText} TOKEN=${secret}` }),
    });
    // When
    const exit = await Effect.runPromiseExit(
      Effect.scoped(harness.service.setup({ defaultDomain: "lndo.site" })),
    );
    // Then
    const failure = watcherFailure(exit);
    const record = readRecord(harness.files);
    for (const detail of [failure.detail, record.detail]) {
      expect(detail).not.toContain(secret);
      expect(detail).toContain("[redacted]");
    }
  });

  test("masks registered values in watcher failures and persisted diagnostics", async () => {
    // Given
    const secret = "watcher-registered-canary";
    const redaction = makeRedactionService();
    const redact = await Effect.runPromise(redaction.forProfile("secrets"));
    const harness = makeHarness(undefined, {
      readTraefikLogs: () => Effect.succeed({ providerId: "lando", text: `${failureText} ${secret}` }),
      redactDiagnostic: redact.redactString,
    });
    await Effect.runPromise(redaction.registerValues([secret]));
    // When
    const exit = await Effect.runPromiseExit(
      Effect.scoped(harness.service.setup({ defaultDomain: "lndo.site" })),
    );
    // Then
    const failure = watcherFailure(exit);
    const record = readRecord(harness.files);
    for (const detail of [failure.detail, record.detail]) {
      expect(detail).not.toContain(secret);
      expect(detail).toContain("[redacted]");
    }
  });

  test("offers non-privileged recovery before host tuning when the watcher fails", async () => {
    // Given
    const harness = makeHarness(undefined, { readTraefikLogs: readFailure });
    // When
    const exit = await Effect.runPromiseExit(
      Effect.scoped(harness.service.setup({ defaultDomain: "lndo.site" })),
    );
    // Then
    const { remediation } = watcherFailure(exit);
    const firstSentence = remediation.split(/[.!?](?:\s|$)/u)[0] ?? "";
    expect(firstSentence.trim().length).toBeGreaterThan(0);
    expect(firstSentence).not.toMatch(/sysctl|sudo/iu);
  });

  test("still fails with RouterWatcherError when diagnostic persistence fails", async () => {
    // Given: watcher evidence cannot be written.
    const harness = makeHarness("watcher-diagnostic.json", { readTraefikLogs: readFailure });
    // When
    const exit = await Effect.runPromiseExit(
      Effect.scoped(harness.service.setup({ defaultDomain: "lndo.site" })),
    );
    // Then: the tagged watcher error is preserved even if the record is missing.
    const failure = watcherFailure(exit);
    expect(failure.failureClass).toBe("inotify-limit");
    expect(harness.files.has(recordPath)).toBe(false);
    expect(harness.files.has(markerPath)).toBe(false);
  });

  test("redacts URL userinfo that spans the detail bound", async () => {
    // Given: a matching line whose userinfo secret starts before char 300 and whose @ is after it.
    const secret = "watcher-url-secret-credential-ABCDEFGH";
    const head =
      'level=error msg="Cannot start the provider *file.Provider" error="error adding file watcher for http://user:';
    const padding = "x".repeat(280 - head.length);
    const logText = `${head}${padding}${secret}@example.com/etc/traefik/dynamic: no space left on device"`;
    expect(logText.indexOf("@")).toBeGreaterThan(300);
    const harness = makeHarness(undefined, {
      readTraefikLogs: () => Effect.succeed({ providerId: "lando", text: logText }),
    });
    // When
    const exit = await Effect.runPromiseExit(
      Effect.scoped(harness.service.setup({ defaultDomain: "lndo.site" })),
    );
    // Then
    const failure = watcherFailure(exit);
    const record = readRecord(harness.files);
    for (const detail of [failure.detail, record.detail]) {
      expect(detail).not.toContain(secret);
      expect(detail).toContain("[redacted]");
    }
  });

  test("reads logs once after services start and before routing files are written", async () => {
    // Given
    let reads = 0;
    const harness = makeHarness(undefined, {
      readTraefikLogs: () =>
        Effect.sync(() => {
          reads += 1;
          expect(harness.ensured).toEqual([["traefik", "traefik-diagnostics"]]);
          expect(harness.files.has(fallbackPath)).toBe(false);
          expect(harness.files.has(markerPath)).toBe(false);
          return { providerId: "lando", text: 'level=info msg="Configuration loaded from flags."' };
        }),
    });
    // When
    await Effect.runPromise(Effect.scoped(harness.service.setup({ defaultDomain: "lndo.site" })));
    // Then
    expect(reads).toBe(1);
    expect(harness.files.has(fallbackPath)).toBe(true);
    expect(harness.files.has(markerPath)).toBe(true);
  });
});
