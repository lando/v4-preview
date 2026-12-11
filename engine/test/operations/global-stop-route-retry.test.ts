import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProxyApplyError, ProxyError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  type AppPlan,
  type AppliedAppPlan,
  ServiceName,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import { RouterService, RuntimeProviderRegistry, type ServiceRuntimeInfo } from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppliedAppPlanFixture,
  makeServicePlanFixture,
  makeTestRouterService,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { Effect } from "effect";
import { globalStop } from "../../src/operations/global-lifecycle.ts";
import { makeUnavailableRouter } from "../../src/subsystems/proxy/api.ts";
import { globalPlanAt, globalTeardownHarness } from "../../src/testing/global-teardown.ts";

test("selected global stop retries failed route cleanup after its container was removed", async () => {
  // Given applied routes and containers, with the first route publication failing after removal.
  const dataRoot = await mkdtemp(join(tmpdir(), "lando-global-stop-route-retry-"));
  try {
    const base = appliedPlanRecord(globalPlanAt(AbsolutePath.make(join(dataRoot, "global"))));
    const [service] = Object.values(base.services);
    if (service === undefined) throw new Error("fixture requires an applied service");
    const plan: AppliedAppPlan = makeAppliedAppPlanFixture({
      ...base,
      services: {
        ...base.services,
        [ServiceName.make("sibling")]: makeServicePlanFixture({
          ...service,
          name: ServiceName.make("sibling"),
        }),
      },
      routes: ["ssh-agent", "sibling"].map((name) => ({
        hostname: `${name}.lndo.site`,
        priority: 2,
        scheme: "http",
        service: ServiceName.make(name),
        endpoint: 80,
        backend: { service: ServiceName.make(name), protocol: "http", port: 80 },
      })),
      primaryService: base.primaryService,
    });
    const containers = new Map<string, ServiceRuntimeInfo>(
      ["ssh-agent", "sibling"].map((name) => [
        name,
        {
          app: plan.id,
          appRoot: plan.root,
          providerId: plan.provider,
          service: ServiceName.make(name),
          containerId: `${name}-container`,
          status: "running",
          publications: { status: "unknown" },
        },
      ]),
    );
    const removed: string[] = [];
    const provider = {
      ...TestRuntimeProvider,
      id: "lando",
      appliedPlans: Effect.succeed([appliedPlanRecord(plan)]),
      list: () => Effect.sync(() => Array.from(containers.values())),
      bringDownObserved: (observation: ServiceRuntimeInfo) =>
        Effect.sync(() => {
          removed.push(String(observation.containerId));
          containers.delete(String(observation.service));
          return { service: observation.service, action: "removed" as const };
        }),
      ensureReady: Effect.die("route retry must not start the runtime"),
      apply: () => Effect.die("route retry must not recreate containers"),
      restart: () => Effect.die("route retry must not restart containers"),
      bringDown: () => Effect.die("selected stop must not destroy the whole app"),
    };
    let routeAttempts = 0;
    let persistedRoutes = plan.routes;
    const router = {
      ...makeTestRouterService(),
      setup: () => Effect.die("stop must not set up the router"),
      applyRoutes: (routes: AppPlan["routes"]) =>
        Effect.gen(function* () {
          routeAttempts++;
          if (routeAttempts === 1)
            return yield* Effect.fail(
              new ProxyApplyError({
                message: "route apply failed",
                proxyId: "test",
                app: plan.id,
                remediation: "Retry route publication.",
              }),
            );
          persistedRoutes = routes;
          return { app: plan.id, appliedRoutes: routes, authorities: [] };
        }),
    };
    const harness = await globalTeardownHarness(dataRoot, { plan: appliedPlanRecord(plan) });
    const stop = globalStop({ services: ["ssh-agent"] }).pipe(
      Effect.provideService(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({
          appliedPlansFor: () => Effect.succeed([appliedPlanRecord(plan)]),
          readAppliedPlanStrict: () => Effect.succeed(appliedPlanRecord(plan)),
          list: Effect.succeed([plan.provider]),
          select: () => Effect.succeed(provider),
        }),
      ),
      Effect.provideService(RouterService, router),
      Effect.provide(harness.layer),
    );
    const first = await Effect.runPromise(stop.pipe(Effect.result));
    expect(first).toMatchObject({ _tag: "Failure", failure: { _tag: "ProxyApplyError" } });
    expect(harness.calls).toEqual(["pre-global-stop"]);
    // When the same command retries after the selected container is already gone.
    const retry = await Effect.runPromise(stop);
    // Then route cleanup succeeds, the receipt stays honest, and the sibling container and route survive.
    expect(retry).toMatchObject({ outcome: "unchanged", servicesStopped: [] });
    expect(routeAttempts).toBe(2);
    expect(persistedRoutes.map((route) => String(route.service))).toEqual(["sibling"]);
    expect(removed).toEqual(["ssh-agent-container"]);
    expect(Array.from(containers.values()).map((container) => container.containerId)).toEqual([
      "sibling-container",
    ]);
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("selected global stop without a selectable router stops the service and warns instead of republishing", async () => {
  // Given: a routed global app and a router that cannot be selected.
  const dataRoot = await mkdtemp(join(tmpdir(), "lando-global-stop-unavailable-router-"));
  try {
    const base = appliedPlanRecord(globalPlanAt(AbsolutePath.make(join(dataRoot, "global"))));
    const [service] = Object.values(base.services);
    if (service === undefined) throw new Error("fixture requires an applied service");
    const names = ["ssh-agent", "sibling"];
    const plan: AppliedAppPlan = makeAppliedAppPlanFixture({
      ...base,
      services: {
        ...base.services,
        [ServiceName.make("sibling")]: makeServicePlanFixture({
          ...service,
          name: ServiceName.make("sibling"),
        }),
      },
      routes: names.map((name) => ({
        hostname: `${name}.lndo.site`,
        priority: 2,
        scheme: "http",
        service: ServiceName.make(name),
        endpoint: 80,
        backend: { service: ServiceName.make(name), protocol: "http", port: 80 },
      })),
      primaryService: base.primaryService,
    });
    const services: ServiceRuntimeInfo[] = names.map((name) => ({
      app: plan.id,
      appRoot: plan.root,
      providerId: plan.provider,
      service: ServiceName.make(name),
      containerId: `${name}-container`,
      status: "running",
      publications: { status: "unknown" },
    }));
    const harness = await globalTeardownHarness(dataRoot, { plan: appliedPlanRecord(plan), services });
    const reason = new ProxyError({
      message: "Router service missing is not installed.",
      proxyId: "missing",
      remediation: "Install a RouterService plugin or configure `defaultRouterService` to an installed id.",
    });
    const router = makeUnavailableRouter(reason);

    // When
    const result = await Effect.runPromise(
      globalStop({ services: ["ssh-agent"] }).pipe(
        Effect.provideService(RouterService, router),
        Effect.provide(harness.layer),
      ),
    );

    // Then: the selected container is stopped and kept, and the skipped route update is reported.
    expect(result).toMatchObject({ outcome: "stopped", servicesStopped: ["ssh-agent"] });
    expect(harness.stopped.map((stopped) => stopped.containerId)).toEqual(["ssh-agent-container"]);
    expect(harness.removed).toEqual([]);
    const warnings = harness.events.flatMap((event) => (event._tag === "message.warn" ? [event] : []));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      code: "LANDO_ROUTES_NOT_REPUBLISHED",
      remediation: reason.remediation,
      context: { owner: String(plan.id), stopped: "ssh-agent" },
    });
    expect(warnings[0]?.body).toContain("not updated");
    expect(warnings[0]?.body).toContain(reason.message);
    expect(warnings[0]?.body).not.toContain(reason.remediation);
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});
