import { describe, expect, test } from "bun:test";
import { realpath } from "node:fs/promises";
import { invokeOperation } from "@lando/core/cli/operations";
import { HostProxyOpenerError } from "@lando/engine/services/host-opener";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { stripAnsi } from "@lando/renderer/console-layout";
import { OpenTargetUnresolvedError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  type AppPlan,
  ProviderId,
  type RoutePlan,
  ServiceName,
  type StartedService,
  appIdentityKey,
  isWildcardHostname,
} from "@lando/sdk/schema";
import {
  AppPlanner,
  EventService,
  LandofileService,
  ProcessRunner,
  RouterService,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppPlanFixture,
  makeServicePlanFixture,
  makeTestRouterService,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { Cause, Effect, Exit, Layer, Result, Stream } from "effect";

import {
  type OpenAppOptions,
  openApp,
  openForPlan,
  openOptionsFromInput,
  renderOpenAppResult,
} from "../../../src/cli/commands/open.ts";
import type { RenderContext } from "../../../src/cli/renderer-boundary.ts";
import { renderTerminalQr } from "../../../src/cli/terminal-qr.ts";
import { connections, routeRow } from "../connection-fixtures.ts";

const route = (over: Pick<RoutePlan, "hostname" | "scheme"> & { readonly service: string }): RoutePlan => ({
  priority: 2,
  ...over,
  service: ServiceName.make(over.service),
  backend: { service: ServiceName.make(over.service), protocol: "http", port: 80 },
});

const makePlan = (routes: RoutePlan[], serviceNames: string[]): AppPlan => {
  const services: Record<string, unknown> = {};
  for (const name of serviceNames)
    services[name] = {
      name,
      routes: [],
      endpoints: [{ kind: "internal", protocol: "http", port: 80 }],
    };
  return {
    id: "myapp",
    name: "myapp",
    root: "/srv/apps/myapp",
    services,
    routes,
  } as unknown as AppPlan;
};

const record = (failOnUrl?: string) => ({
  commands: [] as (readonly string[])[],
  events: [] as { tag: string; url: string }[],
  failOnUrl,
});

const layers = (rec: ReturnType<typeof record>, redaction: "stub" | "real" = "stub") =>
  Layer.mergeAll(
    Layer.succeed(
      ProcessRunner,
      ProcessRunner.of({
        run: ({ cmd, args }) => {
          rec.commands.push([cmd, ...(args ?? [])]);
          return Effect.succeed({
            exitCode: rec.failOnUrl !== undefined && args?.includes(rec.failOnUrl) ? 1 : 0,
            stdout: "",
            stderr: "",
          });
        },
        stream: () => Stream.die("nu"),
        streamWithExit: () => Stream.die("nu"),
      }),
    ),
    Layer.succeed(
      EventService,
      EventService.of({
        publish: (event: { _tag: string; url?: string }) => {
          rec.events.push({ tag: event._tag, url: event.url ?? "" });
          return Effect.void;
        },
        subscribe: () => Stream.die("nu"),
        subscribeQueue: Effect.die("nu"),
        waitFor: () => Effect.die("nu"),
        subscribeWithHistory: () => Effect.never,
        waitForAny: () => Effect.die("nu"),
        query: () => Effect.die("nu"),
      }),
    ),
    Layer.succeed(
      RedactionService,
      redaction === "real"
        ? makeRedactionService()
        : RedactionService.of({
            ...makeRedactionService(),
            payloadValues: () => Effect.succeed(() => ({ substring: [], wholeToken: [] })),
            forProfile: () =>
              Effect.succeed({
                redactString: (t: string) => `RED(${t})`,
                redactPrefix: (t: string) => ({ text: `RED(${t})`, open: undefined }),
                redactValue: (v) => v,
              }),
          }),
    ),
  );

const observed = (plan: AppPlan, ports = { http: 80, https: 443 }) =>
  Object.values(plan.services).map((service) => ({
    name: String(service.name),
    state: "running",
    connections: [],
    routes:
      plan.router?.enabled === false
        ? []
        : plan.routes
            .filter((route) => route.service === service.name)
            .map((route) => {
              const protocol = route.scheme === "http" ? "http" : "https";
              const port = ports[protocol];
              const address = {
                host: route.hostname,
                protocol,
                port,
                pathPrefix: route.pathPrefix ?? "",
              } as const;
              const suffix = port === (protocol === "http" ? 80 : 443) ? "" : `:${port}`;
              return isWildcardHostname(route.hostname)
                ? routeRow({ ...address, hostMatch: "pattern" })
                : routeRow({
                    ...address,
                    hostMatch: "exact",
                    url: `${protocol}://${route.hostname}${suffix}${address.pathPrefix}`,
                  });
            }),
  })) satisfies readonly StartedService[];

const run = (plan: AppPlan, options: OpenAppOptions, rec: ReturnType<typeof record>) =>
  Effect.runPromiseExit(openForPlan(plan, options, observed(plan)).pipe(Effect.provide(layers(rec))));

test("open --all omits the HTTP twin of an explicit HTTPS root without rewriting the URL", async () => {
  const plan = makePlan(
    [
      route({ hostname: "web.test", scheme: "http", service: "web" }),
      { ...route({ hostname: "web.test", scheme: "https", service: "web" }), pathPrefix: "/" },
      { ...route({ hostname: "web.test", scheme: "http", service: "web" }), pathPrefix: "/docs" },
    ],
    ["web"],
  );
  const result = await Effect.runPromise(
    invokeOperation(openForPlan(plan, { all: true, print: true }, observed(plan))).pipe(
      Effect.provide(layers(record())),
    ),
  );
  expect(result).toMatchObject({
    ok: true,
    value: { targets: [{ url: "https://web.test/" }, { url: "http://web.test/docs" }] },
  });
});

test.each([{}, { service: "web" }, { all: true }])(
  "refuses a route with a noncanonical path without printing it: %j",
  async (selection) => {
    const plan = makePlan(
      [{ ...route({ hostname: "web.test", scheme: "https", service: "web" }), pathPrefix: "/docs/../admin" }],
      ["web"],
    );
    const result = await Effect.runPromise(
      invokeOperation(openForPlan(plan, { ...selection, print: true }, observed(plan))).pipe(
        Effect.provide(layers(record())),
      ),
    );
    expect(result).toMatchObject({
      ok: false,
      error: { _tag: "OpenTargetUnresolvedError", app: "myapp", services: ["web"] },
    });
  },
);

const httpsPlan = () =>
  makePlan([route({ hostname: "web.myapp.lndo.site", scheme: "https", service: "web" })], ["web"]);

describe("openForPlan", () => {
  test.each([false, true])(
    "public operation driver uses applied observations with route published=%s",
    async (published) => {
      const rec = record();
      const appRoot = AbsolutePath.make(await realpath(process.cwd()));
      const identity = { appRoot, ownerKey: appIdentityKey("owner", appRoot) };
      const name = ServiceName.make("web");
      const providerId = ProviderId.make("test");
      const plan: AppPlan = makeAppPlanFixture({
        name: "myapp",
        root: identity.appRoot,
        identity,
        provider: providerId,
        routes: [
          { ...route({ hostname: "applied.test", scheme: "https", service: "web" }), pathPrefix: "/v1" },
        ],
        services: {
          [name]: makeServicePlanFixture({
            name,
            provider: providerId,
            type: "generic",
            endpoints: [{ kind: "published", protocol: "http", port: 80, publication: {} }],
          }),
        },
      });
      const inspected: string[] = [];
      const provider = {
        ...TestRuntimeProvider,
        id: "test",
        inspect: (target: Parameters<typeof TestRuntimeProvider.inspect>[0]) => {
          inspected.push(String(target.service));
          return Effect.succeed({
            app: target.app,
            service: target.service,
            providerId,
            status: "running" as const,
            publications: {
              status: "present" as const,
              bindings: [{ port: 80, transport: "tcp" as const, bindAddress: "127.0.0.1", hostPort: 49152 }],
            },
          });
        },
      };
      const runtime = Layer.mergeAll(
        layers(rec),
        Layer.succeed(AppPlanner, AppPlanner.of({ plan: () => Effect.die("must use applied plan") })),
        Layer.succeed(
          LandofileService,
          LandofileService.of({ discover: Effect.die("must not load edited config") }),
        ),
        Layer.succeed(
          RuntimeProviderRegistry,
          makeTestRuntimeProviderRegistry({
            appliedPlansFor: () => Effect.succeed([plan]),
            appliedState: () => Effect.succeed({ kind: "applied" as const, plan }),
            list: Effect.succeed([providerId]),
            select: () => Effect.succeed(provider),
          }),
        ),
        Layer.succeed(
          RouterService,
          RouterService.of({
            ...makeTestRouterService(),
            status: Effect.die("status is not route evidence"),
            observeRoutes: (_app, routes) =>
              Effect.succeed({
                configuredAuthorities: [{ hostname: "applied.test", scheme: "https", port: 443 }],
                observation: published
                  ? {
                      status: "present",
                      publications: routes.map((route) => ({
                        route,
                        authority: { hostname: route.hostname, scheme: "https", port: 9443 },
                      })),
                    }
                  : { status: "missing" },
              }),
          }),
        ),
      );
      const result = await Effect.runPromise(
        invokeOperation(openApp({ print: true })).pipe(Effect.provide(runtime)),
      );
      expect(result).toMatchObject({
        ok: true,
        value: {
          launch: "printed",
          targets: [{ url: published ? "https://applied.test:9443/v1" : "http://localhost:49152" }],
        },
      });
      expect(inspected).toEqual(["web"]);
      expect(rec.commands).toEqual([]);
      expect(rec.events).toEqual([]);
    },
  );
  test("--print uses observed ingress ports without launching", async () => {
    const rec = record();
    const plan = makePlan(
      [
        route({ hostname: "web.myapp.lndo.site", scheme: "https", service: "web" }),
        route({ hostname: "api.myapp.lndo.site", scheme: "http", service: "api" }),
      ],
      ["web", "api"],
    );
    const result = await Effect.runPromise(
      openForPlan(plan, { print: true, all: true }, observed(plan, { http: 8080, https: 8443 })).pipe(
        Effect.provide(layers(rec)),
      ),
    );
    expect(result.targets.map((target) => target.url)).toEqual([
      "https://web.myapp.lndo.site:8443",
      "http://api.myapp.lndo.site:8080",
    ]);
    expect(result.launch).toBe("printed");
    expect(rec.commands).toEqual([]);
    expect(rec.events).toEqual([]);
  });

  test("S5 no routes fails with OpenTargetUnresolvedError listing services", async () => {
    const rec = record();
    const exit = await run(makePlan([], ["web", "db"]), { platform: "linux", env: { DISPLAY: ":0" } }, rec);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const err = Result.getOrThrow(Cause.findError(exit.cause)) as {
        _tag: string;
        message: string;
        services?: string[];
        remediation?: string;
      };
      expect(err._tag).toBe("OpenTargetUnresolvedError");
      expect(err.services).toEqual(["web", "db"]);
      expect(err.message).toContain("web, db");
      expect(err.remediation).toContain("proxy");
    }
    expect(rec.commands).toEqual([]);
  });

  test("a disabled router says so instead of blaming missing proxy config", async () => {
    // Given: the app declares a route, but the router that would publish it is off.
    const rec = record();
    const plan = { ...httpsPlan(), router: { enabled: false } };

    // When
    const exit = await run(plan, { platform: "linux", env: { DISPLAY: ":0" } }, rec);

    // Then: the diagnostic names the real cause and the real way out.
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const err = Result.getOrThrow(Cause.findError(exit.cause)) as {
        readonly _tag: string;
        readonly message: string;
        readonly remediation?: string;
      };
      expect(err._tag).toBe("OpenTargetUnresolvedError");
      expect(err.message).toContain("router is disabled");
      expect(err.remediation).toContain("router:");
      expect(err.remediation).toContain("enabled: true");
      expect(err.remediation).not.toContain("Declare a route");
    }
    expect(rec.commands).toEqual([]);
  });

  test("selection miss reports the bad selector instead of missing proxy config", async () => {
    const rec = record();
    const exit = await run(httpsPlan(), { service: "api", platform: "linux", env: { DISPLAY: ":0" } }, rec);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const err = Result.getOrThrow(Cause.findError(exit.cause)) as {
        readonly _tag: string;
        readonly message: string;
        readonly remediation?: string;
      };
      expect(err._tag).toBe("OpenTargetUnresolvedError");
      expect(err.message).toContain("No openable URL matched --service api");
      expect(err.remediation).toContain("Choose one of the listed services");
      expect(err.remediation).not.toContain("proxy");
    }
    expect(rec.commands).toEqual([]);
  });

  const wildcard = route({ hostname: "*.x", scheme: "https", service: "web" });
  const concrete = route({ hostname: "concrete.x", scheme: "https", service: "api" });
  const wildcardOnly = makePlan([wildcard], ["web"]);
  const wildcardWithSibling = makePlan([wildcard, concrete], ["web", "api"]);

  test.each([
    [
      "service selection with a concrete sibling",
      wildcardWithSibling,
      { service: "web" },
      "service web declares only hostname-pattern routes",
      "publish an HTTP port",
    ],
    [
      "default selection",
      wildcardOnly,
      {},
      "the app declares only hostname-pattern routes",
      "publish an HTTP port",
    ],
    [
      "--all",
      wildcardOnly,
      { all: true },
      "the app declares only hostname-pattern routes",
      "publish an HTTP port",
    ],
  ] as const)("diagnoses a pattern for %s", async (_label, plan, selection, diagnosis, remediation) => {
    const rec = record();
    const error = await Effect.runPromise(
      Effect.flip(openForPlan(plan, selection, observed(plan))).pipe(Effect.provide(layers(rec))),
    );

    expect(error).toBeInstanceOf(OpenTargetUnresolvedError);
    expect(error).toMatchObject({ app: "myapp", services: Object.keys(plan.services) });
    expect(error.message).toContain(diagnosis);
    expect(error.message).toContain("*.x");
    expect(error.remediation).toContain(remediation);
    expect(rec.commands).toEqual([]);
  });

  test("a pattern-only service can still open its active HTTP publication", async () => {
    const rows = observed(wildcardOnly).map((row) => ({
      ...row,
      connections: [...row.connections, ...connections(["http://localhost"])],
    }));
    const result = await Effect.runPromise(
      openForPlan(wildcardOnly, { service: "web", print: true }, rows).pipe(Effect.provide(layers(record()))),
    );

    expect(result.targets).toEqual([
      { service: "web", hostname: "localhost", scheme: "http", url: "http://localhost" },
    ]);
  });

  test("an inactive concrete sibling keeps the generic error for a mixed service", async () => {
    const plan = makePlan([wildcard, route({ ...concrete, service: "web" })], ["web"]);
    const rows = observed(plan).map((row) => ({
      ...row,
      routes: row.routes.map((route) =>
        route.hostMatch === "exact" ? { ...route, state: "inactive" as const } : route,
      ),
    }));
    const error = await Effect.runPromise(
      Effect.flip(openForPlan(plan, { service: "web" }, rows)).pipe(Effect.provide(layers(record()))),
    );

    expect(error).toBeInstanceOf(OpenTargetUnresolvedError);
    expect(error.message).toContain("No active host HTTP(S) connection");
  });

  test("S7 headless host degrades to printed with a note, no opener, no events", async () => {
    const rec = record();
    const exit = await run(httpsPlan(), { platform: "linux", env: {} }, rec);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value.launch).toBe("headless-degraded");
      expect(exit.value.note).toBeDefined();
      expect(exit.value.targets.map((t) => t.url)).toEqual(["https://web.myapp.lndo.site"]);
    }
    expect(rec.commands).toEqual([]);
    expect(rec.events).toEqual([]);
  });

  test("S9 opening publishes redacted pre/post-open-url per URL and calls the opener", async () => {
    const rec = record();
    const exit = await run(httpsPlan(), { platform: "linux", env: { DISPLAY: ":0" } }, rec);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) expect(exit.value.launch).toBe("opened");
    expect(rec.commands).toEqual([["xdg-open", "https://web.myapp.lndo.site"]]);
    expect(rec.events).toEqual([
      { tag: "pre-open-url", url: "RED(https://web.myapp.lndo.site)" },
      { tag: "post-open-url", url: "RED(https://web.myapp.lndo.site)" },
    ]);
  });

  test("failed later opens still publish a matching post-open-url event", async () => {
    const secondUrl = "https://api.myapp.lndo.site";
    const rec = record(secondUrl);
    const exit = await run(
      makePlan(
        [
          route({ hostname: "web.myapp.lndo.site", scheme: "https", service: "web" }),
          route({ hostname: "api.myapp.lndo.site", scheme: "https", service: "api" }),
        ],
        ["web", "api"],
      ),
      { all: true, platform: "linux", env: { DISPLAY: ":0" } },
      rec,
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Result.getOrThrow(Cause.findError(exit.cause))).toBeInstanceOf(HostProxyOpenerError);
    }
    expect(rec.commands).toEqual([
      ["xdg-open", "https://web.myapp.lndo.site"],
      ["xdg-open", secondUrl],
    ]);
    expect(rec.events).toEqual([
      { tag: "pre-open-url", url: "RED(https://web.myapp.lndo.site)" },
      { tag: "post-open-url", url: "RED(https://web.myapp.lndo.site)" },
      { tag: "pre-open-url", url: "RED(https://api.myapp.lndo.site)" },
      { tag: "post-open-url", url: "RED(https://api.myapp.lndo.site)" },
    ]);
  });

  test("--print skips opening and events", async () => {
    const rec = record();
    const exit = await run(httpsPlan(), { print: true, platform: "linux", env: { DISPLAY: ":0" } }, rec);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) expect(exit.value.launch).toBe("printed");
    expect(rec.commands).toEqual([]);
    expect(rec.events).toEqual([]);
  });

  test("--qr prints and does not launch a browser", async () => {
    const rec = record();
    const exit = await run(httpsPlan(), { qr: true, platform: "linux", env: { DISPLAY: ":0" } }, rec);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value.launch).toBe("printed");
      expect(exit.value.targets.map((target) => target.url)).toEqual(["https://web.myapp.lndo.site"]);
    }
    expect(rec.commands).toEqual([]);
    expect(rec.events).toEqual([]);
  });

  test("openOptionsFromInput maps --qr", () => {
    expect(openOptionsFromInput({ flags: { qr: true } }).qr).toBe(true);
    expect(openOptionsFromInput({ flags: { print: true } }).qr).toBeUndefined();
  });

  test("openOptionsFromInput maps --path", () => {
    expect(openOptionsFromInput({ flags: { path: "/user/login" } }).path).toBe("/user/login");
  });

  test.each([
    ["https://web.myapp.lndo.site", "/user/login", "https://web.myapp.lndo.site/user/login"],
    ["https://web.myapp.lndo.site", "/user/login/", "https://web.myapp.lndo.site/user/login/"],
    ["https://web.myapp.lndo.site", "/?a=1", "https://web.myapp.lndo.site/?a=1"],
    ["https://web.myapp.lndo.site", "/#/inbox", "https://web.myapp.lndo.site/#/inbox"],
    ["https://web.myapp.lndo.site", "/foo%20bar", "https://web.myapp.lndo.site/foo%20bar"],
  ] as const)("--print keeps no-path output unchanged and joins %s + %s", async (base, path, url) => {
    const rec = record();
    const without = await Effect.runPromise(
      openForPlan(httpsPlan(), { print: true }, observed(httpsPlan())).pipe(Effect.provide(layers(rec))),
    );
    expect(without.targets.map((target) => target.url)).toEqual([base]);
    const withPath = await Effect.runPromise(
      openForPlan(httpsPlan(), { print: true, path }, observed(httpsPlan())).pipe(
        Effect.provide(layers(rec)),
      ),
    );
    expect(withPath.targets.map((target) => target.url)).toEqual([url]);
    expect(withPath.launch).toBe("printed");
    expect(rec.commands).toEqual([]);
    expect(rec.events).toEqual([]);
  });

  test.each([
    [{ ...route({ hostname: "web.test", scheme: "https", service: "web" }), pathPrefix: "/docs" }, "/docs"],
    [{ ...route({ hostname: "web.test", scheme: "https", service: "web" }), pathPrefix: "/docs/" }, "/docs/"],
  ] as const)("keeps the %s route prefix when appending --path", async (planRoute, prefix) => {
    const plan = makePlan([planRoute], ["web"]);
    const rec = record();
    const result = await Effect.runPromise(
      openForPlan(plan, { print: true, path: "/user/login" }, observed(plan)).pipe(
        Effect.provide(layers(rec)),
      ),
    );
    expect(result.targets.map((target) => target.url)).toEqual([
      `https://web.test${prefix.replace(/\/$/u, "")}/user/login`,
    ]);
    expect(rec.commands).toEqual([]);
  });

  test("--service, --all, and json include --path in the existing url field", async () => {
    const plan = makePlan(
      [
        route({ hostname: "web.myapp.lndo.site", scheme: "https", service: "web" }),
        route({ hostname: "api.myapp.lndo.site", scheme: "https", service: "api" }),
      ],
      ["web", "api"],
    );
    const rec = record();
    const service = await Effect.runPromise(
      openForPlan(plan, { print: true, service: "api", path: "/status" }, observed(plan)).pipe(
        Effect.provide(layers(rec)),
      ),
    );
    expect(service.targets).toEqual([
      {
        service: "api",
        hostname: "api.myapp.lndo.site",
        scheme: "https",
        url: "https://api.myapp.lndo.site/status",
      },
    ]);
    const all = await Effect.runPromise(
      openForPlan(plan, { print: true, all: true, path: "/status" }, observed(plan)).pipe(
        Effect.provide(layers(rec)),
      ),
    );
    expect(all.targets.map((target) => target.url)).toEqual([
      "https://web.myapp.lndo.site/status",
      "https://api.myapp.lndo.site/status",
    ]);
    const json = await Effect.runPromise(
      openForPlan(
        plan,
        { json: true, path: "/status", platform: "linux", env: { DISPLAY: ":0" } },
        observed(plan),
      ).pipe(Effect.provide(layers(rec))),
    );
    expect(json.launch).toBe("printed");
    expect(json.targets[0]?.url).toBe("https://web.myapp.lndo.site/status");
    expect(json.targets[0]).not.toHaveProperty("path");
    expect(rec.commands).toEqual([]);
  });

  test("--qr prints the joined URL and does not launch", async () => {
    const rec = record();
    const exit = await run(
      httpsPlan(),
      { qr: true, path: "/user/login", platform: "linux", env: { DISPLAY: ":0" } },
      rec,
    );
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value.launch).toBe("printed");
      expect(exit.value.targets.map((target) => target.url)).toEqual([
        "https://web.myapp.lndo.site/user/login",
      ]);
    }
    expect(rec.commands).toEqual([]);
    expect(rec.events).toEqual([]);
  });

  test("applies --path to a direct-port fallback", async () => {
    const rows = observed(wildcardOnly).map((row) => ({
      ...row,
      connections: [...row.connections, ...connections(["http://localhost"])],
    }));
    const rec = record();
    const result = await Effect.runPromise(
      openForPlan(wildcardOnly, { service: "web", print: true, path: "/user/login" }, rows).pipe(
        Effect.provide(layers(rec)),
      ),
    );
    expect(result.targets).toEqual([
      { service: "web", hostname: "localhost", scheme: "http", url: "http://localhost/user/login" },
    ]);
    expect(rec.commands).toEqual([]);
  });

  test.each(["/foo/../bar", "//evil.example", "/\\host", "/..;x/admin", "/%2e%2e;x/admin"])(
    "rejects %s before launching",
    async (path) => {
      const rec = record();
      const exit = await run(httpsPlan(), { path, platform: "linux", env: { DISPLAY: ":0" } }, rec);
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const err = Result.getOrThrow(Cause.findError(exit.cause));
        expect(err).toMatchObject({ _tag: "CommandInputValidationError", field: "path" });
        expect(JSON.stringify(err)).not.toContain(path);
      }
      expect(rec.commands).toEqual([]);
      expect(rec.events).toEqual([]);
    },
  );

  test("opening with --path publishes redacted base URLs and launches the joined URL", async () => {
    const rec = record();
    const path = "/user/reset/1/1730000000/drupal-uli-secret-canary-9f3a2b/login";
    const exit = await run(httpsPlan(), { path, platform: "linux", env: { DISPLAY: ":0" } }, rec);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value.launch).toBe("opened");
      expect(exit.value.targets[0]?.url).toBe(`https://web.myapp.lndo.site${path}`);
    }
    expect(rec.commands).toEqual([["xdg-open", `https://web.myapp.lndo.site${path}`]]);
    expect(rec.events).toEqual([
      { tag: "pre-open-url", url: "RED(https://web.myapp.lndo.site)" },
      { tag: "post-open-url", url: "RED(https://web.myapp.lndo.site)" },
    ]);
  });

  test("the real redactor never sees Drupal or WordPress one-time links in open events", async () => {
    const drupalPath = "/user/reset/1/1730000000/drupal-uli-secret-canary-9f3a2b/login";
    const wordpressPath = "/wp-login.php?action=rp&key=wp-reset-key-canary-7c1e&login=admin";
    const rec = record();
    const runtime = layers(rec, "real");
    const runWith = (path: string) =>
      Effect.runPromiseExit(
        openForPlan(
          httpsPlan(),
          { path, platform: "linux", env: { DISPLAY: ":0" } },
          observed(httpsPlan()),
        ).pipe(Effect.provide(runtime)),
      );

    for (const path of [drupalPath, wordpressPath]) {
      rec.commands.length = 0;
      rec.events.length = 0;
      const exit = await runWith(path);
      expect(Exit.isSuccess(exit)).toBe(true);
      if (Exit.isSuccess(exit)) expect(exit.value.targets[0]?.url).toBe(`https://web.myapp.lndo.site${path}`);
      expect(rec.commands).toEqual([["xdg-open", `https://web.myapp.lndo.site${path}`]]);
      const payload = JSON.stringify(rec.events);
      expect(payload).not.toContain("drupal-uli-secret-canary-9f3a2b");
      expect(payload).not.toContain("wp-reset-key-canary-7c1e");
      expect(rec.events).toEqual([
        { tag: "pre-open-url", url: "https://web.myapp.lndo.site" },
        { tag: "post-open-url", url: "https://web.myapp.lndo.site" },
      ]);
    }
  });

  test.each(["json", "yaml"])(
    "--format=%s without explicit selection + tty does not launch",
    async (format) => {
      const rec = record();
      const exit = await run(
        httpsPlan(),
        {
          ...openOptionsFromInput({ flags: { format } }),
          ttyPresent: true,
          platform: "linux",
          env: { DISPLAY: ":0" },
        },
        rec,
      );
      expect(Exit.isSuccess(exit)).toBe(true);
      if (Exit.isSuccess(exit)) expect(exit.value.launch).toBe("printed");
      expect(rec.commands).toEqual([]);
    },
  );

  test("--json on a headless host reports headless degradation", async () => {
    const rec = record();
    const exit = await run(httpsPlan(), { json: true, platform: "linux", env: {} }, rec);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value.launch).toBe("headless-degraded");
      expect(exit.value.note).toContain("No display server detected");
    }
    expect(rec.commands).toEqual([]);
    expect(rec.events).toEqual([]);
  });

  test.each([
    { ttyPresent: true, launch: "opened", commands: [["xdg-open", "https://web.myapp.lndo.site"]] },
    { ttyPresent: false, launch: "printed", commands: [] },
  ])("--json WITH explicit --service selection is $launch with host tty=$ttyPresent", async (scenario) => {
    const rec = record();
    const exit = await run(
      httpsPlan(),
      {
        json: true,
        ttyPresent: scenario.ttyPresent,
        service: "web",
        platform: "linux",
        env: { DISPLAY: ":0" },
      },
      rec,
    );
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) expect(exit.value.launch).toBe(scenario.launch);
    expect(rec.commands).toEqual([...scenario.commands]);
  });
});

describe("renderOpenAppResult", () => {
  const printed = {
    app: "myapp",
    targets: [
      {
        service: "web",
        hostname: "web.myapp.lndo.site",
        scheme: "https" as const,
        url: "https://web.myapp.lndo.site",
      },
    ],
    launch: "printed" as const,
  };
  const tty: RenderContext = { mode: "lando", format: "text", columns: 80, isTTY: true, colorMode: "auto" };
  const qrFor = (url: string): string => {
    const qr = renderTerminalQr(url);
    expect(qr).toBeDefined();
    return qr ?? "";
  };

  test("prints resolved urls and launch outcome", () => {
    const text = renderOpenAppResult(printed);
    expect(text).toContain("https://web.myapp.lndo.site");
    expect(text).not.toContain(qrFor("https://web.myapp.lndo.site").trimEnd());
  });

  test("local *.lndo.site URLs get a QR only when --qr is set", () => {
    const withoutFlag = renderOpenAppResult(printed, tty);
    const withFlag = renderOpenAppResult(printed, tty, { qr: true });
    expect(stripAnsi(withoutFlag)).toContain("╭─ URLs for myapp");
    expect(stripAnsi(withoutFlag)).toContain("https://web.myapp.lndo.site");
    expect(withoutFlag).not.toContain(qrFor("https://web.myapp.lndo.site").trimEnd());
    expect(withFlag.startsWith(withoutFlag)).toBe(true);
    expect(withFlag).toContain(qrFor("https://web.myapp.lndo.site").trimEnd());
  });

  test("explicit --qr still renders a configured-domain URL", () => {
    // Given
    const url = "https://web.dev.example.test";
    const result = {
      ...printed,
      targets: [{ service: "web", hostname: "web.dev.example.test", scheme: "https" as const, url }],
    };
    const context = { ...tty, routerDefaultDomain: "dev.example.test" };
    // When
    const output = renderOpenAppResult(result, context, { qr: true });
    // Then
    expect(output).toContain(qrFor(url).trimEnd());
  });

  test("loopback 127.0.0.1 URLs get a QR only when --qr is set", () => {
    const loopback = {
      ...printed,
      targets: [
        {
          service: "web",
          hostname: "127.0.0.1",
          scheme: "http" as const,
          url: "http://127.0.0.1:8080",
        },
      ],
    };
    const withoutFlag = renderOpenAppResult(loopback, tty);
    expect(stripAnsi(withoutFlag)).toContain("http://127.0.0.1:8080");
    expect(withoutFlag).not.toContain(qrFor("http://127.0.0.1:8080").trimEnd());
    expect(renderOpenAppResult(loopback, tty, { qr: true })).toContain(
      qrFor("http://127.0.0.1:8080").trimEnd(),
    );
  });

  test("localhost and ::1 URLs get a QR only when --qr is set", () => {
    const localhost = {
      ...printed,
      targets: [
        {
          service: "web",
          hostname: "localhost",
          scheme: "http" as const,
          url: "http://localhost:8080",
        },
      ],
    };
    const ipv6 = {
      ...printed,
      targets: [
        {
          service: "web",
          hostname: "[::1]",
          scheme: "http" as const,
          url: "http://[::1]:8080",
        },
      ],
    };
    const localhostPlain = renderOpenAppResult(localhost, tty);
    expect(stripAnsi(localhostPlain)).toContain("http://localhost:8080");
    expect(localhostPlain).not.toContain(qrFor("http://localhost:8080").trimEnd());
    expect(renderOpenAppResult(localhost, tty, { qr: true })).toContain(
      qrFor("http://localhost:8080").trimEnd(),
    );
    const ipv6Plain = renderOpenAppResult(ipv6, tty);
    expect(stripAnsi(ipv6Plain)).toContain("http://[::1]:8080");
    expect(ipv6Plain).not.toContain(qrFor("http://[::1]:8080").trimEnd());
    expect(renderOpenAppResult(ipv6, tty, { qr: true })).toContain(qrFor("http://[::1]:8080").trimEnd());
  });

  test("--qr on a pipe prints URLs and skips the QR", () => {
    const text = renderOpenAppResult(printed, { ...tty, isTTY: false }, { qr: true });
    expect(text).toBe("Resolved:\nweb\thttps://web.myapp.lndo.site\n");
  });

  test("prints the URL list then unlabeled QRs for each target", () => {
    const result = {
      ...printed,
      targets: [
        {
          service: "web",
          hostname: "web.myapp.lndo.site",
          scheme: "https" as const,
          url: "https://web.myapp.lndo.site",
        },
        {
          service: "api",
          hostname: "api.myapp.lndo.site",
          scheme: "https" as const,
          url: "https://api.myapp.lndo.site",
        },
      ],
    };
    const base = renderOpenAppResult(result, tty);
    expect(renderOpenAppResult(result, tty, { qr: true })).toBe(
      `${base}${qrFor("https://web.myapp.lndo.site")}${qrFor("https://api.myapp.lndo.site")}`,
    );
  });

  test("skips a QR for an overlong URL and still prints it", () => {
    const overlong = `https://share.example.test/${"a".repeat(4000)}`;
    const result = {
      ...printed,
      targets: [
        {
          service: "web",
          hostname: "share.example.test",
          scheme: "https" as const,
          url: overlong,
        },
      ],
    };
    const withoutQr = renderOpenAppResult(result, tty);
    const withQr = renderOpenAppResult(result, tty, { qr: true });
    expect(withQr).toBe(withoutQr);
    expect(stripAnsi(withQr).replace(/\n│\s*/gu, "")).toContain(overlong);
  });

  test("--qr stays URL-only in JSON format", () => {
    const text = renderOpenAppResult(printed, { ...tty, format: "json" }, { qr: true });
    expect(text).toBe("Resolved:\nweb\thttps://web.myapp.lndo.site\n");
  });
});

test("default open follows a generated HTTPS route when the service's primary listener is HTTP", async () => {
  // Given: per-scheme plans leave the primary plain listener HTTP and route to TLS.
  const plan = makePlan(
    [route({ hostname: "web.myapp.lndo.site", scheme: "https", service: "web" })],
    ["web"],
  );
  const service = plan.services[ServiceName.make("web")];
  if (service === undefined) throw new Error("web service missing");
  const primaryPlan: AppPlan = makeAppPlanFixture({
    ...plan,
    services: {
      [ServiceName.make("web")]: makeServicePlanFixture({
        ...service,
        endpoints: [
          { kind: "internal", protocol: "http", port: 80, name: "web", primary: true },
          { kind: "internal", protocol: "https", port: 443, name: "web-https" },
        ],
        certs: { cn: "web.myapp.internal", sans: ["web.myapp.internal"], caId: "mkcert" },
      }),
    },
    primaryService: plan.primaryService,
  });
  const rows: readonly StartedService[] = [
    {
      name: ServiceName.make("web"),
      state: "running",
      connections: [],
      routes: [
        {
          hostMatch: "exact",
          binding: "assigned",
          state: "active",
          host: "web.myapp.lndo.site",
          protocol: "https",
          port: 443,
          pathPrefix: "",
          url: "https://web.myapp.lndo.site",
          endpoint: { port: 443, transport: "tcp", names: ["web-https"], primary: false },
        },
      ],
    },
  ] satisfies readonly StartedService[];
  const rec = record();
  // When
  const result = await Effect.runPromise(
    openForPlan(primaryPlan, { print: true }, rows).pipe(Effect.provide(layers(rec))),
  );
  // Then
  expect(result.targets).toEqual([
    { service: "web", hostname: "web.myapp.lndo.site", scheme: "https", url: "https://web.myapp.lndo.site" },
  ]);
});
