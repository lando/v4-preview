import { describe, expect, test } from "bun:test";
import { FileSyncStartError, ProviderUnavailableError, ServiceNotFoundError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  type AppPlan,
  type AppPlanBase,
  type AppliedAppPlan,
  BUILD_PREPARE_EXTENSION_KEY,
  type FileSyncSessionInfo,
  FileSyncSessionRef,
  PortablePath,
  type ServiceContainerChange,
  ServiceName,
  type ServicePlan,
  type ServiceRunObservation,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import type {
  ApplyOptions,
  ScanVerdict,
  ServiceRuntimeFields,
  ServiceRuntimeInfo,
  UrlScannerShape,
} from "@lando/sdk/services";
import { RouterService, UrlScanner } from "@lando/sdk/services";
import { TestFileSyncEngine, makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Cause, DateTime, Effect, Exit } from "effect";

import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { startReadinessTreeId, startScanTreeId } from "../../src/operations/start-progress.ts";
import { withAcceleratedBind } from "../accelerated-plan.ts";
import { publicUrlRouter } from "../lifecycle/route-url-fixture.ts";
import { byTag, makeHarness, plan, web } from "./start-progress-topology-support.ts";

const redis: ServicePlan = makeServicePlanFixture({
  ...web,
  name: ServiceName.make("redis"),
  type: "redis",
  command: ["redis-server"],
  endpoints: [
    {
      kind: "published",
      port: 6379,
      protocol: "tcp",
      name: "redis",
      publication: {},
    },
  ],
});

const worker: ServicePlan = makeServicePlanFixture({
  ...redis,
  name: ServiceName.make("worker"),
  type: "worker",
  command: ["node", "worker.js"],
  endpoints: [],
});

const route = {
  hostname: "web.test",
  scheme: "http" as const,
  service: web.name,
  priority: 2,
  backend: { service: web.name, port: 3000, protocol: "http" as const },
};

const twoServicePlan = (): AppPlan =>
  makeAppPlanFixture({
    ...plan,
    routes: [route],
    services: { [web.name]: makeServicePlanFixture({ ...web, routes: [{ index: 0 }] }), [redis.name]: redis },
    primaryService: plan.primaryService,
  });

const api: ServicePlan = makeServicePlanFixture({
  ...web,
  name: ServiceName.make("api"),
  endpoints: [
    { kind: "published", port: 3000, protocol: "http", name: "http", publication: { hostPort: 4000 } },
  ],
});

const twoHttpPlan = (): AppPlan =>
  makeAppPlanFixture({
    ...plan,
    services: { [web.name]: web, [api.name]: api },
    primaryService: plan.primaryService,
  });

const threeServicePlan = (): AppPlan =>
  makeAppPlanFixture({
    ...plan,
    services: { [web.name]: web, [redis.name]: redis, [worker.name]: worker },
    primaryService: plan.primaryService,
  });

const runtimeFor = (
  plannedApp: AppPlan,
  service: ServiceName,
  extras: Partial<ServiceRuntimeFields> | ServiceRunObservation = {},
): ServiceRuntimeInfo => ({
  app: plannedApp.id,
  service,
  providerId: plannedApp.provider,
  status: "running" as const,
  containerId: `cid-${String(service)}`,
  publications: {
    status: "present",
    bindings:
      service === redis.name
        ? [{ port: 6379, transport: "tcp", bindAddress: "127.0.0.1", hostPort: 34567 }]
        : service === web.name
          ? [{ port: 3000, transport: "tcp", bindAddress: "127.0.0.1", hostPort: 3000 }]
          : service === api.name
            ? [{ port: 3000, transport: "tcp", bindAddress: "127.0.0.1", hostPort: 4000 }]
            : [],
  },
  ...extras,
});

const runSelected = (
  plannedApp: AppPlan,
  options: Parameters<typeof makeHarness>[0] & {
    readonly operation?: "restart" | "rebuild";
    readonly services?: ReadonlyArray<ServiceName>;
    readonly signal?: AbortSignal;
    readonly afterApply?: (applied: AppPlan, runtimes: Map<string, ServiceRuntimeInfo>) => void;
    readonly buildResult?: <P extends AppPlanBase>(selected: P) => P;
    readonly containerChanges?: (applied: AppPlan) => Readonly<Record<string, ServiceContainerChange>>;
  } = {},
) => {
  const applyCalls: Array<{ readonly plan: AppPlan; readonly options: ApplyOptions }> = [];
  const buildCalls: Array<{ readonly plan: AppPlanBase; readonly refresh?: boolean }> = [];
  const appBuildCalls: Array<{ readonly plan: AppPlanBase; readonly force: boolean | undefined }> = [];
  const stopCalls: ServiceName[] = [];
  const calls: string[] = [];
  const applyRoutes: string[] = [];
  const removeRoutes: string[] = [];
  const runtimes = new Map<string, ServiceRuntimeInfo>(
    Object.values(plannedApp.services).map((service) => [
      String(service.name),
      runtimeFor(plannedApp, service.name),
    ]),
  );
  const harness = makeHarness({
    plannedApp,
    onBuild: (buildPlan, buildOptions) => {
      if (buildPlan.id !== plannedApp.id) return;
      buildCalls.push({
        plan: buildPlan,
        ...(buildOptions?.refresh === undefined ? {} : { refresh: buildOptions.refresh }),
      });
    },
    onBuildApp: (appPlan, appBuildOptions) => {
      appBuildCalls.push({ plan: appPlan, force: appBuildOptions?.force });
    },
    onApply: (applied, applyOptions) => {
      calls.push("apply");
      applyCalls.push({ plan: applied, options: applyOptions ?? { reconcile: false } });
      options.afterApply?.(applied, runtimes);
    },
    onStop: (target) => {
      stopCalls.push(target.service);
    },
    applyOutcome: (applied) => {
      const services = options.containerChanges?.(applied);
      return services === undefined ? undefined : { changed: true, services };
    },
    inspect: (target) =>
      Effect.succeed(runtimes.get(String(target.service)) ?? runtimeFor(plannedApp, target.service)),
    ...options,
  });
  const router = publicUrlRouter();
  const operation = (options.operation === "rebuild" ? rebuildApp : restartApp)(
    {
      ...(options.services === undefined ? {} : { services: options.services }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    },
    {
      plan: plannedApp,
      root: plannedApp.root,
      app: { kind: "user", id: plannedApp.id, root: plannedApp.root },
    },
  ).pipe(
    Effect.provideService(RouterService, {
      ...router,
      applyRoutes: (routes, owner) =>
        Effect.sync(() => {
          calls.push("routes");
          applyRoutes.push(...routes.map((applied) => applied.hostname));
        }).pipe(Effect.andThen(router.applyRoutes(routes, owner))),
      removeRoutes: (owner) => Effect.sync(() => void removeRoutes.push(owner.ownerKey)),
    }),
    Effect.provide(harness.layer),
  );
  return {
    harness,
    operation,
    applyCalls,
    buildCalls,
    appBuildCalls,
    stopCalls,
    calls,
    applyRoutes,
    removeRoutes,
    runtimes,
  };
};

describe("selected service restart", () => {
  test("applies only the selected service with default build and reconciliation policies", async () => {
    // Given a started two-service app whose selected container is unchanged.
    const plannedApp = twoServicePlan();
    const selected = runSelected(plannedApp, { services: [redis.name] });
    // When only redis is restarted.
    const result = await Effect.runPromise(selected.operation);
    // Then it stops and applies the one selected service without forcing recreation.
    expect(selected.stopCalls).toEqual([redis.name]);
    expect(selected.applyCalls).toHaveLength(1);
    expect(selected.applyCalls[0]?.options).toMatchObject({ reconcile: false });
    expect(selected.applyCalls[0]?.options.complete).toBeUndefined();
    expect(Object.keys(selected.applyCalls[0]?.plan.services ?? {})).toEqual([redis.name]);
    // The record keeps web's applied route, so the selected service's refs stay valid.
    expect(selected.applyCalls[0]?.options.recordedPlan?.routes).toEqual(plannedApp.routes);
    expect(Object.keys(selected.applyCalls[0]?.options.recordedPlan?.services ?? {})).toEqual([redis.name]);
    // The artifact build ran with the default cache policy and the app build was not forced.
    expect(selected.buildCalls).toHaveLength(1);
    expect(selected.buildCalls[0]?.refresh).toBeUndefined();
    expect(selected.appBuildCalls).toHaveLength(1);
    expect(selected.appBuildCalls[0]?.force).toBeUndefined();
    expect(Object.keys(selected.appBuildCalls[0]?.plan.services ?? {})).toEqual([redis.name]);
    // The container kept its identity and no replacement notice was published.
    expect(selected.runtimes.get("redis")?.containerId).toBe("cid-redis");
    expect(selected.runtimes.get("web")?.containerId).toBe("cid-web");
    expect(byTag(selected.harness.events, "message.info")).toEqual([]);
    expect(result.servicesStarted.map((service) => service.name)).toEqual([redis.name]);
  });

  test("announces a reported replacement without inspecting the container before apply", async () => {
    // Given the provider reports that apply replaced the selected container.
    const plannedApp = twoServicePlan();
    let applied = false;
    const selected = runSelected(plannedApp, {
      services: [redis.name],
      containerChanges: () => ({ redis: { action: "replaced", reason: "config" } }),
      afterApply: () => {
        applied = true;
      },
      inspect: (target) => {
        if (!applied) throw new Error("selected restart inspected before apply");
        return Effect.succeed(runtimeFor(plannedApp, target.service));
      },
    });
    // When only redis is restarted.
    const result = await Effect.runPromise(selected.operation);
    // Then the replacement is announced from the apply result and the result carries it.
    expect(byTag(selected.harness.events, "message.info").map((event) => event.body)).toEqual([
      "Lando replaced redis's container because its configuration changed.",
    ]);
    expect(result.servicesStarted[0]?.container).toEqual({ action: "replaced", reason: "config" });
    expect(selected.applyCalls[0]?.options).toMatchObject({ reconcile: false });
    expect(selected.appBuildCalls.map(({ plan: appPlan }) => Object.keys(appPlan.services))).toEqual([
      ["redis"],
    ]);
    expect(selected.runtimes.get("web")?.containerId).toBe("cid-web");
  });

  test("names the anonymous volumes a reported replacement removed", async () => {
    const plannedApp = twoServicePlan();
    const selected = runSelected(plannedApp, {
      services: [redis.name],
      containerChanges: () => ({
        redis: { action: "replaced", reason: "bind-source", anonymousVolumes: ["/data"] },
      }),
    });
    // When the restart runs.
    await Effect.runPromise(selected.operation);
    // Then the notice names the lost data and how to keep it.
    expect(byTag(selected.harness.events, "message.info").map((event) => event.body)).toEqual([
      "Lando replaced redis's container because a mounted host path changed. Its anonymous volume at /data went with it; declare that path under storage: to keep its data.",
    ]);
  });

  test("announces a reported creation of an absent selected container", async () => {
    const plannedApp = twoServicePlan();
    const selected = runSelected(plannedApp, {
      services: [redis.name],
      containerChanges: () => ({ redis: { action: "created" } }),
    });
    // When the restart runs.
    const result = await Effect.runPromise(selected.operation);
    // Then it announces the creation from the apply result.
    expect(byTag(selected.harness.events, "message.info").map((event) => event.body)).toEqual([
      "redis had no container, so Lando created one.",
    ]);
    expect(result.servicesStarted[0]?.container).toEqual({ action: "created" });
  });

  test("publishes no notice when the provider reports no container outcomes", async () => {
    const plannedApp = twoServicePlan();
    const selected = runSelected(plannedApp, {
      services: [redis.name],
      afterApply: (applied, runtimes) => {
        for (const service of Object.values(applied.services)) {
          const current = runtimes.get(String(service.name));
          if (current === undefined) continue;
          runtimes.set(String(service.name), {
            ...current,
            containerId: `recreated-${String(service.name)}`,
          });
        }
      },
    });
    // When the restart runs without a container report.
    const result = await Effect.runPromise(selected.operation);
    // Then observation changes alone prove nothing, and no container field is invented.
    expect(byTag(selected.harness.events, "message.info")).toEqual([]);
    expect(result.servicesStarted[0]?.container).toBeUndefined();
  });

  test("refuses without an applied plan before any stop, hook, or build", async () => {
    // Given no ownership-matched applied plan.
    const selected = runSelected(twoServicePlan(), {
      services: [redis.name],
      resolveAppliedPlan: () => Effect.succeed(undefined),
      appliedPlans: [],
    });
    // When a selected restart runs.
    const error = await Effect.runPromise(Effect.flip(selected.operation));
    // Then it refuses with the start remediation before doing anything.
    expect(error).toBeInstanceOf(ProviderUnavailableError);
    expect(error).toMatchObject({ _tag: "ProviderUnavailableError", operation: "restart" });
    expect(error.remediation).toContain("lando start");
    expect(selected.stopCalls).toEqual([]);
    expect(selected.applyCalls).toEqual([]);
    expect(selected.buildCalls).toEqual([]);
    expect(byTag(selected.harness.events, "pre-init")).toEqual([]);
    expect(byTag(selected.harness.events, "pre-restart")).toEqual([]);
    expect(byTag(selected.harness.events, "pre-service-stop")).toEqual([]);
  });

  test("refuses a new accelerated session before stopping", async () => {
    // Given a selected accelerated bind whose session the applied plan never prepared.
    const plannedApp = withAcceleratedBind(twoServicePlan(), redis.name, {
      type: "bind",
      source: AbsolutePath.make(`${plan.root}/data`),
      target: PortablePath.make("/data"),
      readOnly: false,
      realization: "accelerated",
      mountKey: "data",
      excludes: [],
    });
    const applied = twoServicePlan();
    const selected = runSelected(plannedApp, {
      services: [redis.name],
      resolveAppliedPlan: () => Effect.succeed(applied),
      fileSync: {
        ...TestFileSyncEngine,
        id: "mutagen",
        isAvailable: Effect.succeed(true),
        listSessions: () => Effect.succeed([]),
      },
    });
    // When the restart preflights the accelerated bundle.
    const error = await Effect.runPromise(Effect.flip(selected.operation));
    // Then it refuses before any stop with file-sync remediation.
    expect(error).toBeInstanceOf(FileSyncStartError);
    expect(error.message).toContain("redis");
    expect(error.remediation).toContain("lando start");
    expect(selected.stopCalls).toEqual([]);
    expect(selected.applyCalls).toEqual([]);
  });

  test("refuses an accelerated session the applied record holds under another engine", async () => {
    // Given a selected accelerated bind whose applied session spec matches but names another engine.
    const mount = {
      type: "bind" as const,
      source: AbsolutePath.make(`${plan.root}/data`),
      target: PortablePath.make("/data"),
      readOnly: false,
      realization: "accelerated" as const,
      mountKey: "data",
      excludes: [],
    };
    const plannedApp = withAcceleratedBind(twoServicePlan(), redis.name, mount);
    const previous = withAcceleratedBind(twoServicePlan(), redis.name, mount);
    const recordedPrevious = appliedPlanRecord(previous);
    const applied: AppliedAppPlan = {
      ...recordedPrevious,
      fileSync: previous.fileSync.map((entry) => ({ ...entry, engineId: "other-engine" })),
    };
    const selected = runSelected(plannedApp, {
      services: [redis.name],
      resolveAppliedPlan: () => Effect.succeed(applied),
      fileSync: {
        ...TestFileSyncEngine,
        id: "mutagen",
        isAvailable: Effect.succeed(true),
        listSessions: () => Effect.succeed([]),
      },
    });
    // When the restart preflights the selected sessions.
    const error = await Effect.runPromise(Effect.flip(selected.operation));
    // Then it refuses before any stop, because only start switches the sync engine.
    expect(error).toBeInstanceOf(FileSyncStartError);
    expect(error.remediation).toContain("lando start");
    expect(selected.stopCalls).toEqual([]);
    expect(selected.applyCalls).toEqual([]);
  });

  test("refuses a removed accelerated session before stopping", async () => {
    // Given an applied accelerated bind that the desired plan turned back into an ordinary bind.
    const applied = withAcceleratedBind(twoServicePlan(), redis.name, {
      type: "bind",
      source: AbsolutePath.make(`${plan.root}/data`),
      target: PortablePath.make("/data"),
      readOnly: false,
      realization: "accelerated",
      mountKey: "data",
      excludes: [],
    });
    const selected = runSelected(twoServicePlan(), {
      services: [redis.name],
      resolveAppliedPlan: () => Effect.succeed(applied),
    });
    // When the restart preflights the selected sessions.
    const error = await Effect.runPromise(Effect.flip(selected.operation));
    // Then it refuses before any stop, because only start flushes and retires the sync target.
    expect(error).toBeInstanceOf(FileSyncStartError);
    expect(error.message).toContain("redis");
    expect(error.remediation).toContain("lando start");
    expect(selected.stopCalls).toEqual([]);
    expect(selected.applyCalls).toEqual([]);
  });

  test("leaves the selected services running when the artifact build fails", async () => {
    // Given a selected service whose artifact build fails.
    const selected = runSelected(twoServicePlan(), {
      services: [redis.name],
      buildResult: () => {
        throw new Error("artifact build failed");
      },
    });
    // When the restart builds before it stops anything.
    const exit = await Effect.runPromiseExit(selected.operation);
    // Then it fails without stopping or applying the service.
    expect(Exit.isFailure(exit)).toBe(true);
    expect(selected.stopCalls).toEqual([]);
    expect(selected.applyCalls).toEqual([]);
  });

  test("does not stop services when the restart signal is already aborted", async () => {
    const selected = runSelected(twoServicePlan(), { services: [redis.name], signal: AbortSignal.abort() });

    const exit = await Effect.runPromiseExit(selected.operation);

    expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true);
    expect(selected.stopCalls).toEqual([]);
    expect(selected.applyCalls).toEqual([]);
  });

  test("does not stop the next selected service after cancellation during stop", async () => {
    const controller = new AbortController();
    const stopped: ServiceName[] = [];
    const selected = runSelected(threeServicePlan(), {
      services: [web.name, worker.name],
      signal: controller.signal,
      onStop: (target) => {
        stopped.push(target.service);
        controller.abort();
      },
    });

    const exit = await Effect.runPromiseExit(selected.operation);

    expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true);
    expect(stopped).toEqual([worker.name]);
    expect(selected.applyCalls).toEqual([]);
    expect(byTag(selected.harness.events, "post-restart")).toEqual([]);
  });

  test("interrupts an in-flight apply when the restart signal aborts", async () => {
    const controller = new AbortController();
    const selected = runSelected(twoServicePlan(), {
      services: [redis.name],
      signal: controller.signal,
      onApply: () => controller.abort(),
      applyEffect: Effect.never,
    });

    const exit = await Effect.runPromiseExit(selected.operation);

    expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true);
    expect(byTag(selected.harness.events, "post-restart")).toEqual([]);
  });

  test("stops multiple selected services in reverse plan order", async () => {
    const plannedApp = threeServicePlan();
    const selected = runSelected(plannedApp, { services: [web.name, worker.name] });

    const result = await Effect.runPromise(selected.operation);

    expect(selected.stopCalls).toEqual([worker.name, web.name]);
    expect(Object.keys(selected.applyCalls[0]?.plan.services ?? {})).toEqual(["web", "worker"]);
    expect(result.servicesStarted.map((service) => service.name)).toEqual(["web", "worker"]);
    expect(selected.runtimes.get("redis")?.containerId).toBe("cid-redis");
  });

  test("unknown service fails with ServiceNotFoundError before provider action", async () => {
    const plannedApp = twoServicePlan();
    const selected = runSelected(plannedApp, { services: [ServiceName.make("missing")] });

    const error = await Effect.runPromise(Effect.flip(selected.operation));

    expect(error).toBeInstanceOf(ServiceNotFoundError);
    expect(error).toMatchObject({ _tag: "ServiceNotFoundError", service: "missing" });
    expect(selected.stopCalls).toEqual([]);
    expect(selected.applyCalls).toEqual([]);
  });

  test("refuses a parked dependency outside the selection before stopping anything", async () => {
    // Given worker requires redis, which runs parked outside the selection.
    const plannedApp: AppPlan = makeAppPlanFixture({
      ...plan,
      services: {
        [redis.name]: redis,
        [worker.name]: makeServicePlanFixture({
          ...worker,
          dependsOn: [{ service: redis.name, condition: "service_started", required: true }],
        }),
      },
      primaryService: plan.primaryService,
    });
    const selected = runSelected(plannedApp, { services: [worker.name] });
    selected.runtimes.set(
      String(redis.name),
      runtimeFor(plannedApp, redis.name, { status: "running", parked: true }),
    );
    // When only worker relaunches.
    const error = await Effect.runPromise(Effect.flip(selected.operation));
    // Then it refuses as the provider's dependency gate would, and worker keeps running.
    expect(error).toMatchObject({
      _tag: "ServiceStartError",
      service: "worker",
      remediation:
        "Run `lando start -s redis` to start dependency redis, or `lando start` to start the whole app, then retry.",
      details: { dependencyStopped: { service: "redis", parked: true } },
    });
    expect(selected.stopCalls).toEqual([]);
    expect(selected.applyCalls).toEqual([]);
    expect(byTag(selected.harness.events, "pre-service-stop")).toEqual([]);
  });

  test.each(["restart", "rebuild"] as const)(
    "publishes the composed route table after apply and records it on a selected %s",
    async (operation) => {
      // Given an applied record with web on web.test and a desired plan that moved web to web-new.test.
      const previous = twoServicePlan();
      const plannedApp = makeAppPlanFixture({
        ...previous,
        routes: [{ ...route, hostname: "web-new.test" }],
        primaryService: previous.primaryService,
      });
      // When only redis is selected, web's unapplied route edit must not publish.
      const selected = runSelected(plannedApp, {
        operation,
        services: [redis.name],
        appliedPlans: [previous],
        resolveAppliedPlan: () => Effect.succeed(previous),
      });

      await Effect.runPromise(selected.operation);

      // Then web's applied route is kept, published after apply, and recorded.
      expect(selected.applyRoutes).toEqual(["web.test"]);
      expect(selected.calls).toEqual(["apply", "routes"]);
      expect(selected.applyCalls[0]?.options.recordedPlan?.routes.map((entry) => entry.hostname)).toEqual([
        "web.test",
      ]);
      expect(selected.applyCalls[0]?.options.recordedPlan?.services[redis.name]?.routes).toEqual([]);
      expect(selected.removeRoutes).toEqual([]);
    },
  );

  test("publishes a selected service's changed route instead of its applied one", async () => {
    // Given an applied record with web on web.test and a desired plan that moved it.
    const previous = twoServicePlan();
    const plannedApp = makeAppPlanFixture({
      ...previous,
      routes: [{ ...route, hostname: "web-new.test" }],
      primaryService: previous.primaryService,
    });
    // When web itself is selected.
    const selected = runSelected(plannedApp, {
      services: [web.name],
      appliedPlans: [previous],
      resolveAppliedPlan: () => Effect.succeed(previous),
    });

    await Effect.runPromise(selected.operation);

    // Then the composed table drops web's applied route and publishes the desired one.
    expect(selected.applyRoutes).toEqual(["web-new.test"]);
    expect(selected.applyCalls[0]?.options.recordedPlan?.routes.map((entry) => entry.hostname)).toEqual([
      "web-new.test",
    ]);
    expect(selected.applyCalls[0]?.options.recordedPlan?.services[web.name]?.routes).toEqual([{ index: 0 }]);
  });

  test("binds selected consumers against the retained route, not the pending desired route", async () => {
    const previous = twoServicePlan();
    const consumer = {
      ...redis,
      environment: { PUBLIC_URL: { _tag: "RouteText", parts: [{ service: web.name, encoding: "raw" }] } },
    } satisfies typeof redis;
    const selected = runSelected(
      {
        ...previous,
        services: { ...previous.services, [redis.name]: consumer },
        routes: [{ ...route, hostname: "web-new.test" }],
      },
      {
        services: [redis.name],
        appliedPlans: [previous],
        resolveAppliedPlan: () => Effect.succeed(previous),
      },
    );
    await Effect.runPromise(selected.operation);
    expect(selected.applyRoutes).toEqual([route.hostname]);
    expect(selected.applyCalls[0]?.plan.services[redis.name]?.environment.PUBLIC_URL).toBe(
      "http://web.test:8080",
    );
  });

  test.each(["restart", "rebuild"] as const)(
    "a selected %s publishes no route for a sibling that stayed down, and the record keeps it (#2648)",
    async (operation) => {
      const plannedApp = twoServicePlan();
      const selected = runSelected(plannedApp, { operation, services: [redis.name] });
      selected.runtimes.set(
        String(web.name),
        runtimeFor(plannedApp, web.name, { status: "exited", exitCode: 0 }),
      );

      await Effect.runPromise(selected.operation);

      expect(selected.applyRoutes).toEqual([]);
      expect(selected.removeRoutes).toHaveLength(1);
      expect(selected.applyCalls[0]?.options.recordedPlan?.routes).toEqual(plannedApp.routes);
    },
  );

  test("keeps a down sibling's route published while a selected consumer reads its URL", async () => {
    const plannedApp = twoServicePlan();
    const consumer = {
      ...redis,
      environment: { PUBLIC_URL: { _tag: "RouteText", parts: [{ service: web.name, encoding: "raw" }] } },
    } satisfies typeof redis;
    const consumerPlan = { ...plannedApp, services: { ...plannedApp.services, [redis.name]: consumer } };
    const selected = runSelected(consumerPlan, { services: [redis.name] });
    selected.runtimes.set(
      String(web.name),
      runtimeFor(consumerPlan, web.name, { status: "exited", exitCode: 0 }),
    );

    await Effect.runPromise(selected.operation);

    expect(selected.applyRoutes).toEqual([route.hostname]);
    expect(selected.applyCalls[0]?.plan.services[redis.name]?.environment.PUBLIC_URL).toBe(
      "http://web.test:8080",
    );
  });

  test.each([
    { operation: "restart", hostname: "web-new.test", prior: "http://web.test:8080", refuses: true },
    { operation: "rebuild", hostname: "web.test", prior: "http://web.test:9080", refuses: true },
    { operation: "restart", hostname: "web.test", prior: undefined, refuses: true },
    { operation: "restart", hostname: "web.test", prior: "http://web.test:8080", refuses: false },
    {
      operation: "restart",
      hostname: "web.test",
      prior: "http://web.test:8080",
      refuses: true,
      routerDisabled: true,
    },
    // A consumer is judged by the facts it binds.
    {
      operation: "rebuild",
      hostname: "web.test",
      prior: "http://web.test:9080",
      refuses: false,
      member: "hostname",
    },
    {
      operation: "rebuild",
      hostname: "web.test",
      prior: "http://web.test:9080",
      refuses: true,
      member: "origin",
    },
    {
      operation: "restart",
      hostname: "web.test",
      prior: "http://web.test:8080/old",
      refuses: false,
      member: "origin",
    },
    {
      operation: "restart",
      hostname: "web.test",
      prior: "http://web.test:9080",
      refuses: true,
      member: "publicPort",
    },
    {
      operation: "restart",
      hostname: "web.test",
      prior: "http://web.test:9080",
      refuses: false,
      member: "scheme",
    },
    { operation: "restart", hostname: "web.test", prior: "http://web.test:8080/old", refuses: true },
    { operation: "restart", hostname: "web.test", prior: undefined, refuses: true, member: "hostname" },
  ] as const)(
    "checks retained URL evidence before stopping ($operation, $hostname, $prior, $member)",
    async ({ operation, hostname, prior, refuses, ...row }) => {
      const previous = twoServicePlan();
      const consumer = {
        ...redis,
        extensions:
          prior === undefined
            ? redis.extensions
            : { ...redis.extensions, "@lando/engine/realized-route-urls": { web: prior } },
        environment: {
          PUBLIC_URL: {
            _tag: "RouteText",
            parts: [
              { service: web.name, ...("member" in row ? { member: row.member } : {}), encoding: "raw" },
            ],
          },
        },
      } satisfies typeof redis;
      const applied = { ...previous, services: { ...previous.services, [redis.name]: consumer } };
      const selected = runSelected(
        {
          ...previous,
          routes: [{ ...route, hostname }],
          ...("routerDisabled" in row ? { router: { enabled: false } } : {}),
        },
        {
          operation,
          services: [web.name],
          appliedPlans: [applied],
          resolveAppliedPlan: () => Effect.succeed(applied),
        },
      );
      const result = await Effect.runPromise(selected.operation.pipe(Effect.result));
      if (!refuses) {
        expect(result).toMatchObject({ _tag: "Success" });
        expect(selected.stopCalls).toEqual([web.name]);
        return;
      }
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "RouteUrlBindingError",
          reason: "retained-consumer",
          service: web.name,
          consumers: [redis.name],
        },
      });
      expect(selected.stopCalls).toEqual([]);
    },
  );

  test("publishes pre-restart and post-restart with selected services and per-service stop events only for them", async () => {
    const plannedApp = twoServicePlan();
    const selected = runSelected(plannedApp, { services: [redis.name] });

    await Effect.runPromise(selected.operation);

    expect(byTag(selected.harness.events, "pre-restart")).toMatchObject([{ services: [redis.name] }]);
    expect(byTag(selected.harness.events, "post-restart")).toMatchObject([{ services: [redis.name] }]);
    expect(byTag(selected.harness.events, "pre-service-stop").map((event) => event.serviceName)).toEqual([
      redis.name,
    ]);
    expect(byTag(selected.harness.events, "post-service-stop").map((event) => event.serviceName)).toEqual([
      redis.name,
    ]);
    expect(byTag(selected.harness.events, "pre-stop")).toEqual([]);
    expect(byTag(selected.harness.events, "pre-start")).toEqual([]);
    expect(byTag(selected.harness.events, "pre-app-stop")).toEqual([]);
  });

  test.each([
    { selectedService: redis.name, acceleratedSibling: false },
    { selectedService: web.name, acceleratedSibling: false },
    { selectedService: redis.name, acceleratedSibling: true },
  ])(
    "file-sync sessions survive a selected container stop and start (%j)",
    async ({ selectedService, acceleratedSibling }) => {
      const redisPlan = withAcceleratedBind(twoServicePlan(), redis.name, {
        type: "bind",
        source: AbsolutePath.make(`${plan.root}/data`),
        target: PortablePath.make("/data"),
        readOnly: false,
        realization: "accelerated",
        mountKey: "data",
        excludes: [],
      });
      const plannedApp = acceleratedSibling
        ? withAcceleratedBind(redisPlan, web.name, {
            type: "bind",
            source: plan.root,
            target: PortablePath.make("/app"),
            readOnly: false,
            realization: "accelerated",
            mountKey: "app-mount",
            excludes: [],
          })
        : redisPlan;
      const sessions: FileSyncSessionInfo[] = plannedApp.fileSync.map(({ session }) => ({
        ref: FileSyncSessionRef.make(`sess-${session.service}`),
        app: session.app,
        service: session.service,
        mountKey: session.mountKey,
        spec: session,
        status: "running",
        lastUpdatedAt: DateTime.makeUnsafe("2026-05-28T00:00:00Z"),
      }));
      const terminated: string[] = [];
      const flushed: string[] = [];
      const selected = runSelected(plannedApp, {
        services: [selectedService],
        appliedFileSyncState: "accelerated",
        fileSync: {
          ...TestFileSyncEngine,
          id: "mutagen",
          sessionsPersistAcrossProcesses: true,
          isAvailable: Effect.succeed(true),
          listSessions: (filter) =>
            Effect.succeed(
              sessions.filter(
                (session) =>
                  (filter.service === undefined || session.service === filter.service) &&
                  (filter.mountKey === undefined || session.mountKey === filter.mountKey),
              ),
            ),
          createSession: () => Effect.die("Selected restart must preserve existing sessions"),
          flushSession: (ref) =>
            Effect.sync(() => {
              flushed.push(String(ref));
            }),
          terminateSession: (ref) =>
            Effect.sync(() => {
              terminated.push(String(ref));
            }),
        },
      });

      await Effect.runPromise(selected.operation);

      expect(terminated).toEqual([]);
      expect(flushed).toEqual(selectedService === redis.name ? ["sess-redis"] : []);
      expect(selected.stopCalls).toEqual([selectedService]);
      expect(selected.applyCalls[0]?.options.recordedPlan?.fileSync).toEqual(
        plannedApp.fileSync.filter(({ session }) => session.service === selectedService),
      );
    },
  );
});

describe.each(["restart", "rebuild"] as const)("selected %s of a service with build.prepare", (operation) => {
  test("settles its paused file-sync session before the job can run, and flushes after", async () => {
    // Given an accelerated web whose build.prepare job writes through its sync volume, and a paused session.
    const accelerated = withAcceleratedBind(plan, web.name, {
      type: "bind",
      source: plan.root,
      target: PortablePath.make("/app"),
      readOnly: false,
      realization: "accelerated",
      mountKey: "app-mount",
      excludes: [],
    });
    const stamped = accelerated.services[web.name];
    if (stamped === undefined) throw new Error("Expected web");
    const plannedApp: AppPlan = makeAppPlanFixture({
      ...accelerated,
      services: {
        [web.name]: makeServicePlanFixture({
          ...stamped,
          extensions: {
            ...stamped.extensions,
            [BUILD_PREPARE_EXTENSION_KEY]: { job: "web-prepare", digest: "d".repeat(64) },
          },
        }),
      },
      primaryService: accelerated.primaryService,
    });
    const order: string[] = [];
    let status: FileSyncSessionInfo["status"] = "paused";
    const selected = runSelected(plannedApp, {
      operation,
      services: [web.name],
      appliedFileSyncState: "accelerated",
      onStop: () => void order.push("stop"),
      onApply: () => void order.push("apply"),
      fileSync: {
        ...TestFileSyncEngine,
        id: "mutagen",
        isAvailable: Effect.succeed(true),
        listSessions: () =>
          Effect.sync(() =>
            plannedApp.fileSync.map(({ session }) => ({
              ref: FileSyncSessionRef.make("sess-web"),
              app: session.app,
              service: session.service,
              mountKey: session.mountKey,
              spec: session,
              status,
              lastUpdatedAt: DateTime.makeUnsafe("2026-05-28T00:00:00Z"),
            })),
          ),
        createSession: () => Effect.die("Selected relaunch must preserve existing sessions"),
        resumeSession: () =>
          Effect.sync(() => {
            status = "running";
            order.push("resume");
          }),
        flushSession: () => Effect.sync(() => void order.push("flush")),
      },
    });

    // When
    await Effect.runPromise(selected.operation);

    // Then the session is running and settled before web stops and the job's apply, and flushed after.
    expect(order).toEqual(["resume", "flush", "stop", "apply", "flush"]);
  });
});

/** A scanner that answers every URL it is given with one verdict and records what it probed. */
const answeringScanner = (verdict: ScanVerdict) => {
  const scanned: string[] = [];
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
            verdict,
            reachable: verdict === "ready",
            ...(verdict === "ready" ? { statusCode: 200 } : { detail: "connection refused" }),
          })),
        };
      }),
  };
  return { scanned, scanner };
};

describe.each(["restart", "rebuild"] as const)("selected %s URL checks", (operation) => {
  test("checks only the relaunched service's URLs", async () => {
    // Given two running HTTP services and a scanner that answers ready.
    const { scanned, scanner } = answeringScanner("ready");
    const selected = runSelected(twoHttpPlan(), { operation, services: [api.name] });
    // When only api is relaunched.
    const result = await Effect.runPromise(
      selected.operation.pipe(Effect.provideService(UrlScanner, scanner)),
    );
    // Then its URL alone is checked and reported.
    expect(scanned).toEqual(["http://localhost:4000/"]);
    expect(result.checks).toEqual([
      expect.objectContaining({ id: "http:api:http://localhost:4000/", verdict: "ready", statusCode: 200 }),
    ]);
  });

  test("an unreachable URL warns without failing the operation", async () => {
    // Given a scanner that cannot reach the relaunched service.
    const { scanner } = answeringScanner("lando-error");
    const selected = runSelected(twoHttpPlan(), { operation, services: [api.name] });
    // When only api is relaunched.
    const exit = await Effect.runPromiseExit(
      selected.operation.pipe(Effect.provideService(UrlScanner, scanner)),
    );
    // Then the operation succeeds with one unreachable warning.
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(
      byTag(selected.harness.events, "message.warn").filter(({ code }) => code === "LANDO_URL_UNREACHABLE"),
    ).toMatchObject([{ context: { url: "http://localhost:4000/" } }]);
  });

  test("checks after readiness and before the post hook", async () => {
    // Given a scanner and the relaunch's event stream.
    const { scanner } = answeringScanner("ready");
    const plannedApp = twoHttpPlan();
    const selected = runSelected(plannedApp, { operation, services: [api.name] });
    // When only api is relaunched.
    await Effect.runPromise(selected.operation.pipe(Effect.provideService(UrlScanner, scanner)));
    // Then the scan tree opens after readiness settles and before post-restart or post-rebuild.
    const events = selected.harness.events;
    const readinessDone = events.findIndex(
      (event) =>
        event._tag === "task.tree.complete" && event.parentId === startReadinessTreeId(String(plannedApp.id)),
    );
    const scanStart = events.findIndex(
      (event) => event._tag === "task.tree.start" && event.parentId === startScanTreeId(plannedApp.id),
    );
    const postHook = events.findIndex((event) => event._tag === `post-${operation}`);
    expect(readinessDone).toBeGreaterThanOrEqual(0);
    expect(scanStart).toBeGreaterThan(readinessDone);
    expect(postHook).toBeGreaterThan(scanStart);
  });
});
