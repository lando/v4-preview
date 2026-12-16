import { expect, test } from "bun:test";
import { ProxyApplyError } from "@lando/sdk/errors";
import { type AppPlan, FileSyncSessionRef, type RoutePlan, ServiceName } from "@lando/sdk/schema";
import {
  BuildOrchestrator,
  GlobalAppService,
  type LandoEvent,
  type RuntimeProviderShape,
} from "@lando/sdk/services";
import {
  TestFileSyncEngine,
  TestRouterService,
  TestRuntimeProvider,
  makeAppPlanFixture,
  makeServicePlanFixture,
} from "@lando/sdk/test";
import { DateTime, Effect, Layer, Result } from "effect";
import { completeStartup } from "../../src/lifecycle/startup-completion.ts";
import { provideFileSyncEngine } from "../file-sync-engine.ts";
import { plan, web } from "../operations/start-progress-topology-support.ts";

const route = (hostname: string, scheme: RoutePlan["scheme"], service: ServiceName): RoutePlan => ({
  hostname,
  priority: 2,
  scheme,
  service,
  backend: { service, protocol: "http", port: 80 },
});

const selectedPlan: AppPlan = makeAppPlanFixture({
  ...plan,
  services: { [web.name]: web },
  routes: [route("web.test", "http", web.name)],
  primaryService: web.name,
});
const sibling = ServiceName.make("sibling");
const fullPlan: AppPlan = makeAppPlanFixture({
  ...plan,
  services: {
    [web.name]: web,
    [sibling]: makeServicePlanFixture({ ...web, name: sibling }),
  },
  routes: [
    route("web.test", "http", web.name),
    route("*.localhost", "https", sibling),
    route("api-*.localhost", "both", sibling),
  ],
  primaryService: web.name,
});

const routerRuntime = (app: AppPlan) =>
  Layer.succeed(
    GlobalAppService,
    GlobalAppService.of({
      id: "global",
      providerId: Effect.succeed(app.provider),
      root: Effect.die("unused"),
      paths: Effect.die("unused"),
      ensureRoot: Effect.void,
      ensureUserLandofile: Effect.die("unused"),
      ensureRunning: () => Effect.die("unused"),
      regenerateDist: () => Effect.die("unused"),
    }),
  );

const completeSelected = (policy: "selected" | "selected-start", router: typeof TestRouterService) => {
  const events: LandoEvent[] = [];
  const emitter = {
    publish: (event: LandoEvent) => Effect.sync(() => void events.push(event)),
  };
  const builds = BuildOrchestrator.of({
    build: (plan) => Effect.succeed({ plan, artifacts: new Map() }),
    buildApp: () => Effect.void,
  });
  const provider: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    inspect: (target) =>
      Effect.succeed({
        app: fullPlan.id,
        service: target.service,
        providerId: fullPlan.provider,
        status: "running",
        publications: { status: "unknown" },
        lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(0)),
        containerId: String(target.service),
      }),
  };
  const completion = completeStartup({
    policy,
    plan: fullPlan,
    selectedPlan,
    routePlan: fullPlan,
    services: [web.name],
    provider,
    builds,
    router,
    events: emitter,
  }).pipe(
    Effect.provide(routerRuntime(fullPlan)),
    provideFileSyncEngine({
      ...TestFileSyncEngine,
      id: "mutagen",
      isAvailable: Effect.succeed(true),
      listSessions: () => Effect.succeed([]),
      createSession: () => Effect.succeed(FileSyncSessionRef.make("sync")),
      flushSession: () => Effect.void,
    }),
  );
  return { completion, events };
};

test.each(["selected", "selected-start"] as const)(
  "selected %s publishes only servable retained routes and warns after apply succeeds",
  async (policy) => {
    // Given a router that records applied routes and call order.
    const calls: string[] = [];
    const applied: ReadonlyArray<RoutePlan>[] = [];
    const router = {
      ...TestRouterService,
      setup: () => Effect.void,
      applyRoutes: (
        routes: ReadonlyArray<RoutePlan>,
        owner: Parameters<typeof TestRouterService.applyRoutes>[1],
      ) =>
        Effect.sync(() => {
          calls.push("apply");
          applied.push(routes);
          return { app: owner.id, appliedRoutes: routes, authorities: [] };
        }),
    };
    const { completion, events } = completeSelected(policy, router);
    const originalEvents = events.length;

    // When selected completion runs with an unselected service's legacy HTTPS routes in the table.
    const result = await Effect.runPromise(completion);

    // Then the retained legacy legs are dropped or downgraded, the selected route stays verbatim,
    // and the omission warning is published after the apply.
    expect(result).toHaveLength(1);
    expect(applied).toEqual([
      [route("web.test", "http", web.name), route("api-*.localhost", "http", sibling)],
    ]);
    const warnings = events
      .slice(originalEvents)
      .filter((event) => event._tag === "message.warn" && event.code === "LANDO_ROUTES_NOT_REPUBLISHED");
    expect(warnings).toEqual([
      expect.objectContaining({
        body: expect.stringContaining("*.localhost, api-*.localhost"),
        context: { owner: String(fullPlan.id), stopped: "web" },
      }),
    ]);
    expect(calls).toEqual(["apply"]);
  },
);

test("selected completion does not publish the retained-route warning when route publication fails", async () => {
  // Given a router whose apply fails.
  const failure = new ProxyApplyError({
    proxyId: "test",
    app: fullPlan.id,
    message: "offline",
    remediation: "Restore the proxy.",
  });
  const router = {
    ...TestRouterService,
    setup: () => Effect.void,
    applyRoutes: () => Effect.fail(failure),
  };
  const { completion, events } = completeSelected("selected-start", router);

  // When selected completion runs.
  const result = await Effect.runPromise(completion.pipe(Effect.result));

  // Then the apply failure propagates without an omitted-route warning.
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isSuccess(result)) throw new Error("Expected route publication failure");
  expect(result.failure).toBe(failure);
  expect(
    events.filter((event) => event._tag === "message.warn" && event.code === "LANDO_ROUTES_NOT_REPUBLISHED"),
  ).toEqual([]);
});
