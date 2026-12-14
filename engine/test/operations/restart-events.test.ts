import { describe, expect, test } from "bun:test";
import { LandofileEventStepFailedError } from "@lando/sdk/errors";
import { RouterService, ToolingEngine, physicalVolumeLockKey } from "@lando/sdk/services";
import { TestRouterService } from "@lando/sdk/test";
import { Deferred, Effect, Exit, Fiber, Scope } from "effect";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { startApp } from "../../src/operations/start.ts";
import { effectiveEventsForPlan } from "../../src/planner/effective-events.ts";
import { withAuthoredProjectEvents as withProjectEvents } from "./event-plan.ts";
import { recordingEngine } from "./event-recording-engine.ts";
import { byTag, makeHarness, plan, web } from "./start-progress-topology-support.ts";

// Each event step interpolates its tag, which binds as one quoted shell word.
const step = (tag: string) => `'${tag}'`;

const eventPlan = () =>
  withProjectEvents(
    {
      ...plan,
      routes: [
        {
          hostname: "web.test-start.lndo.site",
          priority: 2,
          scheme: "https",
          service: web.name,
          endpoint: 3000,
          backend: { service: web.name, protocol: "http", port: 3000 },
        },
      ],
    },
    {
      "pre-init": ["{{ event._tag }}"],
      "post-init": ["{{ event._tag }}"],
      "pre-restart": ["{{ event._tag }}"],
      "pre-stop": ["{{ event._tag }}"],
      "post-stop": ["{{ event._tag }}"],
      "pre-start": ["{{ event._tag }}"],
      "post-start": ["{{ event._tag }}"],
      "post-restart": ["{{ event._tag }}"],
      "pre-rebuild": ["{{ event._tag }}"],
      "post-rebuild": ["{{ event._tag }}"],
    },
  );

const restartHarness = (
  failure?: string,
  providerOverrides?: NonNullable<Parameters<typeof makeHarness>[0]>["providerOverrides"],
) => {
  const executed: string[] = [];
  const routeRemovals: string[] = [];
  const plannedApp = eventPlan();
  const harness = makeHarness({
    plannedApp,
    ...(providerOverrides === undefined ? {} : { providerOverrides }),
  });
  const operation = restartApp().pipe(
    Effect.provideService(ToolingEngine, recordingEngine(executed, failure)),
    Effect.provideService(RouterService, {
      ...TestRouterService,
      removeRoutes: (owner) => Effect.sync(() => void routeRemovals.push(owner.ownerKey)),
    }),
    Effect.provide(harness.layer),
  );
  return { ...harness, plannedApp, executed, routeRemovals, operation };
};

const startHarness = (failure?: string) => {
  const executed: string[] = [];
  const routeRemovals: string[] = [];
  const plannedApp = eventPlan();
  const harness = makeHarness({ plannedApp });
  const operation = startApp(
    {},
    {
      plan: plannedApp,
      root: plannedApp.root,
      app: { kind: "user", id: plannedApp.id, root: plannedApp.root },
    },
  ).pipe(
    Effect.provideService(ToolingEngine, recordingEngine(executed, failure)),
    Effect.provideService(RouterService, {
      ...TestRouterService,
      removeRoutes: (owner) => Effect.sync(() => void routeRemovals.push(owner.ownerKey)),
    }),
    Effect.provide(harness.layer),
  );
  return { ...harness, plannedApp, executed, routeRemovals, operation };
};

describe("restart lifecycle brackets", () => {
  test("retains physical volume coordination through the stopped callback", async () => {
    const plannedApp = {
      ...plan,
      stores: [{ name: "data", kind: "data" as const, scope: "app" as const }],
    };
    const harness = makeHarness({ plannedApp });
    const callbackEntered = await Effect.runPromise(Deferred.make<void>());
    const releaseCallback = await Effect.runPromise(Deferred.make<void>());
    const competingEntered = await Effect.runPromise(Deferred.make<void>());
    const scope = await Effect.runPromise(Scope.make());
    const target = {
      plan: plannedApp,
      root: plannedApp.root,
      app: { kind: "user" as const, id: plannedApp.id, root: plannedApp.root },
    };
    const operation = restartApp({}, target, {
      scope,
      onStopped: Deferred.succeed(callbackEntered, undefined).pipe(
        Effect.andThen(Deferred.await(releaseCallback)),
      ),
    }).pipe(Effect.provideService(ToolingEngine, recordingEngine([])), Effect.provide(harness.layer));
    const restart = Effect.runFork(operation);
    await Effect.runPromise(Deferred.await(callbackEntered).pipe(Effect.timeout("1 second")));
    const competing = Effect.runFork(
      harness.stateStore.service.withLock(
        physicalVolumeLockKey(JSON.stringify(["endpoint:test", "data"])),
        Deferred.succeed(competingEntered, undefined),
      ),
    );

    const beforeRelease = await Effect.runPromise(Deferred.poll(competingEntered));
    await Effect.runPromise(Deferred.succeed(releaseCallback, undefined));
    await Effect.runPromise(Fiber.join(restart));
    await Effect.runPromise(Fiber.join(competing));
    await Effect.runPromise(Scope.close(scope, Exit.void));

    expect(beforeRelease._tag).toBe("None");
    expect((await Effect.runPromise(Deferred.poll(competingEntered)))._tag).toBe("Some");
  });

  test("event fixtures leave the shared topology plan without lifecycle hooks", () => {
    // Given a shared plan used by the topology tests
    // When a restart fixture attaches its lifecycle hooks
    const plannedApp = eventPlan();
    // Then only the restart fixture carries those hooks
    expect(effectiveEventsForPlan(plannedApp)?.["pre-start"]).toEqual(["{{ event._tag }}"]);
    expect(effectiveEventsForPlan(plan)).toEqual({});
  });

  test("restart brackets retain the inner stop and start event order", async () => {
    // Given
    const harness = restartHarness();
    // When
    await Effect.runPromise(harness.operation);
    // Then
    expect(harness.executed).toEqual(
      [
        "pre-init",
        "post-init",
        "pre-restart",
        "pre-stop",
        "post-stop",
        "pre-start",
        "post-start",
        "post-restart",
      ].map(step),
    );
    expect(byTag(harness.events, "pre-restart")).toMatchObject([
      {
        scope: "app",
        app: { kind: "user", id: plan.id, root: plan.root },
        plan: harness.plannedApp,
        triggeredBy: "app:restart",
      },
    ]);
    expect(byTag(harness.events, "pre-restart")[0]).not.toHaveProperty("services");
    expect(byTag(harness.events, "post-restart")).toMatchObject([
      {
        scope: "app",
        app: { kind: "user", id: plan.id, root: plan.root },
        plan: harness.plannedApp,
      },
    ]);
    expect(byTag(harness.events, "post-restart")[0]).not.toHaveProperty("services");
  });

  test("post-restart does not run when the stop/start pair fails", async () => {
    // Given
    const harness = restartHarness("pre-start");
    // When
    const error = await Effect.runPromise(Effect.flip(harness.operation));
    // Then
    expect(error).toBeInstanceOf(LandofileEventStepFailedError);
    expect(byTag(harness.events, "post-restart")).toEqual([]);
    expect(harness.executed).toEqual(
      ["pre-init", "post-init", "pre-restart", "pre-stop", "post-stop", "pre-start"].map(step),
    );
    expect(harness.routeRemovals).toEqual([]);
  });

  test("rebuild brackets retain the inner stop and start event order", async () => {
    const executed: string[] = [];
    const harness = makeHarness({ plannedApp: eventPlan() });

    await Effect.runPromise(
      rebuildApp().pipe(
        Effect.provideService(ToolingEngine, recordingEngine(executed)),
        Effect.provide(harness.layer),
      ),
    );

    expect(executed).toEqual(
      [
        "pre-init",
        "post-init",
        "pre-rebuild",
        "pre-stop",
        "post-stop",
        "pre-start",
        "post-start",
        "post-rebuild",
      ].map(step),
    );
    expect(byTag(harness.events, "pre-rebuild")).toHaveLength(1);
    expect(byTag(harness.events, "post-rebuild")).toHaveLength(1);
  });

  test("restart of an idle runtime retains published routes", async () => {
    // Given an idle runtime
    const harness = restartHarness(undefined, { getStatus: Effect.succeed({ state: "idle" }) });
    // When the app restarts
    await Effect.runPromise(harness.operation);
    // Then its internal stop withdrew no routes
    expect(byTag(harness.events, "post-restart")).toHaveLength(1);
    expect(harness.routeRemovals).toEqual([]);
  });

  test("post-restart failure propagates without removing started app routes", async () => {
    // Given
    const harness = restartHarness("post-restart");
    // When
    const error = await Effect.runPromise(Effect.flip(harness.operation));
    // Then
    expect(error).toBeInstanceOf(LandofileEventStepFailedError);
    expect(harness.executed.at(-1)).toBe(step("post-restart"));
    expect(harness.routeRemovals).toEqual([]);
  });

  test("post-start failure during restart warns and keeps started app routes", async () => {
    // Given
    const harness = restartHarness("post-start");
    // When
    await Effect.runPromise(harness.operation);
    // Then
    expect(harness.executed).toContain(step("post-start"));
    expect(byTag(harness.events, "post-restart")).toHaveLength(1);
    expect(byTag(harness.events, "message.warn")).toHaveLength(1);
    expect(harness.routeRemovals).toEqual([]);
  });
});

describe("start post-start", () => {
  test("post-start failure warns without removing started app routes", async () => {
    // Given
    const harness = startHarness("post-start");
    // When
    await Effect.runPromise(harness.operation);
    // Then
    expect(harness.executed).toEqual(["pre-init", "post-init", "pre-start", "post-start"].map(step));
    expect(harness.routeRemovals).toEqual([]);
    expect(byTag(harness.events, "post-start")).toHaveLength(1);
    expect(byTag(harness.events, "message.warn")).toHaveLength(1);
  });
});
