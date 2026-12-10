import { describe, expect, test } from "bun:test";
import { authoredInvocationSites, compileInvocationSites } from "@lando/landofile/compiled-sites";
import type { LandoEvent } from "@lando/sdk/events";
import type { AppPlan, EnvironmentValue, RoutePlan, RouteUrlPart, ToolingTaskShape } from "@lando/sdk/schema";
import { EventService, RouterService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { resolveInvocationServiceUrls } from "../../src/operations/invocation-service-urls.ts";
import { serviceCredsScopeForPlan } from "../../src/planner/landofile-scopes.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import { publicUrlRouter } from "../lifecycle/route-url-fixture.ts";
import { plan, web } from "./start-progress-topology-support.ts";
import { recordingScriptEvents } from "./tooling-bun-script-support.ts";

// The test router serves https on 8443, so the current URL is https://applied.test:8443/app.
const route: RoutePlan = {
  hostname: "applied.test",
  scheme: "both",
  pathPrefix: "/app",
  service: web.name,
  priority: 2,
  backend: { service: web.name, port: 3000, protocol: "http" },
};

const part = (member?: RouteUrlPart["member"]): RouteUrlPart => ({
  service: web.name,
  ...(member === undefined ? {} : { member }),
  encoding: "raw" as const,
});

/** An applied plan whose web service binds the given facts and was started with `recorded`. */
const applied = (environment: Record<string, EnvironmentValue>, recorded?: string): AppPlan =>
  makeAppPlanFixture({
    ...plan,
    routes: [route],
    services: {
      ...plan.services,
      [web.name]: makeServicePlanFixture({
        ...web,
        environment,
        extensions:
          recorded === undefined
            ? web.extensions
            : { ...web.extensions, "@lando/engine/realized-route-urls": { [web.name]: recorded } },
      }),
    },
    primaryService: plan.primaryService,
  });

const task: ToolingTaskShape = { service: ":host", cmd: ["echo", "{{ services.web.url }}"] };

const resolve = async (appliedPlan: AppPlan, calls = 1) => {
  const warnings = makeCommandWarnings();
  const events: LandoEvent[] = [];
  const sites = await Effect.runPromise(
    compileInvocationSites(
      authoredInvocationSites(task, "/app/.lando.yml"),
      { services: serviceCredsScopeForPlan(appliedPlan) },
      task,
    ),
  );
  const once = resolveInvocationServiceUrls({
    plan: appliedPlan,
    tool: "probe",
    sites,
    effectivePath: (site) => ["tooling", "probe", ...site.path],
  });
  const resolved = await Effect.runPromise(
    Effect.all(Array.from({ length: calls }, () => once)).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(CommandWarnings, warnings),
          Layer.succeed(EventService, recordingScriptEvents(events)),
          Layer.succeed(RouterService, publicUrlRouter()),
          Layer.succeed(
            RuntimeProviderRegistry,
            makeTestRuntimeProviderRegistry({
              list: Effect.succeed([plan.provider]),
              select: () => Effect.die("host only"),
              readAppliedPlanStrict: () => Effect.succeed(appliedPlan),
            }),
          ),
        ),
      ),
    ),
  );
  return {
    resolved,
    warnings: await Effect.runPromise(warnings.list),
    notices: events.flatMap((event) => (event._tag === "message.warn" ? [event.body] : [])),
  };
};

describe("route fact drift", () => {
  test("warns once per command when a consumer's recorded URL is outdated", async () => {
    // Given web was started while the router served https on 9443
    const stale = applied(
      { APP_URL: { _tag: "RouteText", parts: [part()] } },
      "https://applied.test:9443/app",
    );
    // When an event predicate and its body both resolve the URL in one command
    const { resolved, warnings, notices } = await resolve(stale, 2);
    // Then the invocation still gets the current URL, with one warning and one notice
    expect(resolved[0]).toMatchObject({ web: { url: "https://applied.test:8443/app" } });
    expect(warnings).toEqual([
      {
        code: "LANDO_ROUTE_URL_DRIFT",
        message:
          "web's recorded environment has https://applied.test:9443/app for services.web.url, but it now resolves to https://applied.test:8443/app.",
        remediation: "Run `lando start` to give web the current services.web.url.",
        context: {
          app: plan.id,
          consumer: "web",
          target: "web",
          recorded: "https://applied.test:9443/app",
          current: "https://applied.test:8443/app",
        },
      },
    ]);
    expect(notices).toEqual(warnings.map((warning) => warning.message));
  });

  test.each([
    ["origin", "https://applied.test:9443/", "https://applied.test:9443", "https://applied.test:8443"],
    ["publicPort", "https://applied.test:9443/", "9443", "8443"],
    ["scheme", "http://applied.test:8443/app", "http", "https"],
  ] as const)(
    "records a %s warning and publishes one coded event when it changes",
    async (fact, url, before, after) => {
      const stale = applied({ ROUTE_FACT: { _tag: "RouteText", parts: [part(fact)] } }, url);
      const { warnings, notices } = await resolve(stale);
      expect(warnings.map((warning) => [warning.code, warning.message])).toEqual([
        [
          "LANDO_ROUTE_URL_DRIFT",
          `web's recorded environment has ${before} for services.web.${fact}, but it now resolves to ${after}.`,
        ],
      ]);
      expect(notices).toEqual(warnings.map((warning) => warning.message));
    },
  );

  test.each([
    {
      name: "a hostname reader after a port move",
      environment: { HOST: { _tag: "RouteText", parts: [part("hostname")] } },
      recorded: "https://applied.test:9443/app",
    },
    {
      name: "an origin reader after a path-only edit",
      environment: { ORIGIN: { _tag: "RouteText", parts: [part("origin")] } },
      recorded: "https://applied.test:8443/old",
    },
    {
      name: "a publicPort reader after a path-only edit",
      environment: { PORT: { _tag: "RouteText", parts: [part("publicPort")] } },
      recorded: "https://applied.test:8443/old",
    },
    {
      name: "a scheme reader after a port move",
      environment: { SCHEME: { _tag: "RouteText", parts: [part("scheme")] } },
      recorded: "https://applied.test:9443/app",
    },
    {
      name: "a scheme reader after a path-only edit",
      environment: { SCHEME: { _tag: "RouteText", parts: [part("scheme")] } },
      recorded: "https://applied.test:8443/old",
    },
    {
      name: "a consumer with no recorded evidence",
      environment: { APP_URL: { _tag: "RouteText", parts: [part()] } },
      recorded: undefined,
    },
    {
      name: "a consumer that holds the current URL",
      environment: { APP_URL: { _tag: "RouteText", parts: [part()] } },
      recorded: "https://applied.test:8443/app",
    },
  ] satisfies readonly {
    readonly name: string;
    readonly environment: Record<string, EnvironmentValue>;
    readonly recorded: string | undefined;
  }[])("does not warn about $name", async ({ environment, recorded }) => {
    const { warnings, notices } = await resolve(applied(environment, recorded));
    expect(warnings).toEqual([]);
    expect(notices).toEqual([]);
  });
});
