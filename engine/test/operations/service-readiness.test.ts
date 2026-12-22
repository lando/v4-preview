import { expect, test } from "bun:test";
import { ServiceNotReadyError } from "@lando/sdk/errors";
import { type AppPlan, ServiceName, type ServiceRunObservation } from "@lando/sdk/schema";
import type { RuntimeProviderShape, ServiceRuntimeFields, ServiceRuntimeInfo } from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Clock, DateTime, Deferred, Effect, Exit, Scope, Stream } from "effect";
import { withRetainedSession } from "../../src/operations/retained-session.ts";
import { waitForServiceReadiness } from "../../src/operations/service-readiness.ts";
import { startApp } from "../../src/operations/start.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import * as Events from "../../src/services/event-service.ts";
import { failureOf, runExitUnderClock, successOf } from "../subsystems/healthcheck/support.ts";
import { byTag, makeHarness, plan, web } from "./start-progress-topology-support.ts";

const app = { kind: "user", id: plan.id, root: plan.root } as const;
const target = { app, root: plan.root, plan };
const runtime = (extras: Partial<ServiceRuntimeFields> | ServiceRunObservation = {}): ServiceRuntimeInfo => ({
  app: plan.id,
  service: web.name,
  providerId: plan.provider,
  status: "running" as const,
  publications: { status: "unknown" },
  containerId: "web-container",
  lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(0)),
  ...extras,
});
const health = {
  kind: "command",
  command: ["check"],
  intervalSeconds: 10,
  timeoutSeconds: 1,
  retries: 1,
  startPeriodSeconds: 30,
} as const;
const withHealth = (): AppPlan =>
  makeAppPlanFixture({
    ...plan,
    services: { [web.name]: makeServicePlanFixture({ ...web, healthcheck: health }) },
    primaryService: plan.primaryService,
  });
const logs: RuntimeProviderShape["logs"] = () =>
  Stream.make({ service: web.name, stream: "stderr", line: "fatal startup problem" });
const readinessError = (exit: Exit.Exit<unknown, unknown>): ServiceNotReadyError => {
  const error = failureOf(exit);
  expect(error).toBeInstanceOf(ServiceNotReadyError);
  if (!(error instanceof ServiceNotReadyError)) throw new TypeError("Expected readiness error");
  return error;
};

test("delayed exit without a healthcheck fails start with evidence and retains the applied app", async () => {
  const plannedApp: AppPlan = makeAppPlanFixture({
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
    primaryService: plan.primaryService,
  });
  let destroyed = 0;
  let routesRemoved = 0;
  const inspected = Deferred.makeUnsafe<void>();
  const harness = makeHarness({
    plannedApp,
    logs,
    onDestroy: () => {
      destroyed++;
    },
    onRemoveRoutes: () => {
      routesRemoved++;
    },
    inspect: () =>
      Effect.map(Clock.currentTimeMillis, (now) =>
        runtime(now >= 500 ? { status: "exited" as const, exitCode: 17 } : {}),
      ).pipe(Effect.tap(() => Deferred.succeed(inspected, undefined))),
  });
  const timed = await runExitUnderClock(
    startApp({}, { ...target, plan: plannedApp }).pipe(Effect.provide(harness.layer)),
    "500 millis",
    Deferred.await(inspected),
  );
  expect(readinessError(timed.exit)).toMatchObject({
    reason: "not-running",
    exitCode: 17,
    logTail: { lines: ["fatal startup problem"] },
  });
  expect(timed.elapsedMs).toBe(500);
  expect(destroyed).toBe(0);
  expect(routesRemoved).toBe(0);
  expect(byTag(harness.events, "post-app-start")).toHaveLength(0);
  expect(byTag(harness.events, "post-start")).toHaveLength(0);
});

test("passing after start-period failures returns ready before the grace period ends", async () => {
  const plannedApp = withHealth();
  let attempts = 0;
  const probing = Deferred.makeUnsafe<void>();
  const harness = makeHarness({
    plannedApp,
    inspect: () => Effect.succeed(runtime()),
    exec: () =>
      Effect.sync(() => ({ exitCode: ++attempts < 3 ? 1 : 0, stdout: "", stderr: "" })).pipe(
        Effect.tap(() => Deferred.succeed(probing, undefined)),
      ),
  });
  const timed = await runExitUnderClock(
    startApp({}, { ...target, plan: plannedApp }).pipe(Effect.provide(harness.layer)),
    "2 seconds",
    Deferred.await(probing),
  );
  expect(successOf(timed.exit).servicesStarted[0]?.state).toBe("ready");
  expect(timed.elapsedMs).toBe(2_000);
  expect(attempts).toBe(3);
  expect(byTag(harness.events, "post-start")).toHaveLength(1);
});

test.each(["failed", "timeout"] as const)(
  "an exhausted healthcheck (%s) retains resources",
  async (outcome) => {
    const plannedApp = {
      ...withHealth(),
      services: { [web.name]: { ...web, healthcheck: { ...health, startPeriodSeconds: 0 } } },
    };
    let destroyed = 0;
    const probing = Deferred.makeUnsafe<void>();
    const harness = makeHarness({
      plannedApp,
      inspect: () => Effect.succeed(runtime()),
      logs,
      onDestroy: () => {
        destroyed++;
      },
      exec: () =>
        Deferred.succeed(probing, undefined).pipe(
          Effect.andThen(
            outcome === "timeout" ? Effect.never : Effect.succeed({ exitCode: 1, stdout: "", stderr: "" }),
          ),
        ),
    });
    const timed = await runExitUnderClock(
      startApp({}, { ...target, plan: plannedApp }).pipe(Effect.provide(harness.layer)),
      "1 second",
      Deferred.await(probing),
    );
    expect(readinessError(timed.exit)).toMatchObject({ reason: `healthcheck-${outcome}`, attempts: 1 });
    expect(destroyed).toBe(0);
    expect(byTag(harness.events, "post-start")).toHaveLength(0);
  },
);

test("a service that has passed readiness is still monitored while a sibling waits", async () => {
  const slow = ServiceName.make("slow");
  const plannedApp = {
    ...plan,
    services: {
      [web.name]: web,
      [slow]: { ...web, name: slow, healthcheck: { ...health, startPeriodSeconds: 90 } },
    },
  };
  const provider = {
    ...TestRuntimeProvider,
    id: "lando",
    logs,
    inspect: (selected) =>
      Effect.map(Clock.currentTimeMillis, (now) =>
        runtime({
          service: selected.service,
          lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(-10_000)),
          ...(selected.service === web.name && now >= 3_000
            ? { status: "exited" as const, exitCode: 2 }
            : {}),
        }),
      ),
    exec: () => Effect.never,
  } satisfies RuntimeProviderShape;
  const timed = await runExitUnderClock(
    waitForServiceReadiness({ provider, plan: plannedApp, services: [web.name, slow] }),
    "3 seconds",
  );
  expect(readinessError(timed.exit)).toMatchObject({ service: "web", reason: "not-running", exitCode: 2 });
  expect(timed.elapsedMs).toBe(3_000);
});

test.each([
  { change: "replaced", current: { containerId: "replacement" } },
  { change: "restarted", current: { lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(200)) } },
])("a running container $change during readiness is not described as stopped", async ({ current }) => {
  const provider = {
    ...TestRuntimeProvider,
    logs,
    inspect: () => Effect.map(Clock.currentTimeMillis, (now) => runtime(now >= 250 ? current : {})),
  } satisfies RuntimeProviderShape;
  const timed = await runExitUnderClock(
    waitForServiceReadiness({ provider, plan, services: [web.name] }),
    "250 millis",
  );
  expect(readinessError(timed.exit)).toMatchObject({
    reason: "not-running",
    state: "running",
    lastStatus: expect.stringContaining("restarted"),
    message: "Service web was restarted or replaced while Lando waited for it to be ready.",
    remediation: "Run `lando logs -s web` to diagnose the service and fix it. Then retry `lando start`.",
  });
});

const notStopped = ["created", "restarting", "paused", "removing", "absent", "unknown"] as const;

test.each(notStopped)("a replacement seen as %s is not described as stopped", async (status) => {
  const provider = {
    ...TestRuntimeProvider,
    logs,
    inspect: () =>
      Effect.map(Clock.currentTimeMillis, (now) =>
        runtime(now >= 250 ? { containerId: "replacement", status } : {}),
      ),
  } satisfies RuntimeProviderShape;
  const timed = await runExitUnderClock(
    waitForServiceReadiness({ provider, plan, services: [web.name] }),
    "250 millis",
  );
  expect(readinessError(timed.exit)).toMatchObject({
    reason: "not-running",
    state: status,
    message: "Service web was restarted or replaced while Lando waited for it to be ready.",
    remediation: "Run `lando logs -s web` to diagnose the service and fix it. Then retry `lando start`.",
  });
});

test.each(notStopped)("a service first seen as %s is not described as stopped", async (status) => {
  const provider = {
    ...TestRuntimeProvider,
    logs,
    inspect: () => Effect.succeed(runtime({ status })),
  } satisfies RuntimeProviderShape;
  const timed = await runExitUnderClock(
    waitForServiceReadiness({ provider, plan, services: [web.name] }),
    "0 millis",
  );
  expect(readinessError(timed.exit)).toMatchObject({
    reason: "not-running",
    state: status,
    message: `Service web is not running (container state: ${status}).`,
    remediation: "Run `lando logs -s web` to diagnose the service and fix it. Then retry `lando start`.",
  });
});

test("a replacement that also stopped is reported by its own exit", async () => {
  const provider = {
    ...TestRuntimeProvider,
    logs,
    inspect: () =>
      Effect.map(Clock.currentTimeMillis, (now) =>
        runtime(now >= 250 ? { containerId: "replacement", status: "exited", exitCode: 4 } : {}),
      ),
  } satisfies RuntimeProviderShape;
  const timed = await runExitUnderClock(
    waitForServiceReadiness({ provider, plan, services: [web.name] }),
    "250 millis",
  );
  expect(readinessError(timed.exit).message).toBe("Service web stopped: its command exited with code 4.");
});

test("no-healthcheck services wait only for the remainder of their current two-second startup window", async () => {
  const provider = {
    ...TestRuntimeProvider,
    inspect: () =>
      Effect.succeed(
        runtime({
          lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(-1_500)),
        }),
      ),
  } satisfies RuntimeProviderShape;
  const timed = await runExitUnderClock(
    waitForServiceReadiness({ provider, plan, services: [web.name] }),
    "500 millis",
  );
  expect(successOf(timed.exit)[0]?.state).toBe("running");
  expect(timed.elapsedMs).toBe(500);
});

test("a healthcheck wait fails fast when the process exits rather than exhausting its budget", async () => {
  const provider = {
    ...TestRuntimeProvider,
    logs,
    inspect: () =>
      Effect.map(Clock.currentTimeMillis, (now) =>
        runtime(now >= 250 ? { status: "exited" as const, exitCode: 7 } : {}),
      ),
    exec: () => Effect.never,
  } satisfies RuntimeProviderShape;
  const timed = await runExitUnderClock(
    waitForServiceReadiness({ provider, plan: withHealth(), services: [web.name] }),
    "250 millis",
  );
  expect(readinessError(timed.exit)).toMatchObject({ reason: "not-running", exitCode: 7 });
  expect(timed.elapsedMs).toBe(250);
});

/** A start whose service stops at 100 ms, seen first by a probe that ends then or by the exit watcher. */
const stopsWhileProbed = async (
  seenBy: "failed" | "timeout" | "watcher",
  stopped: Partial<ServiceRuntimeFields> | ServiceRunObservation,
  restart?: string,
) => {
  const warnings = makeCommandWarnings();
  let listenerReads = 0;
  const provider = {
    ...TestRuntimeProvider,
    logs,
    inspect: () => Effect.map(Clock.currentTimeMillis, (now) => runtime(now >= 100 ? stopped : {})),
    exec: () =>
      seenBy === "failed"
        ? Effect.sleep("100 millis").pipe(Effect.as({ exitCode: 1, stdout: "", stderr: "" }))
        : Effect.never,
    execStream: () => {
      listenerReads += 1;
      return Stream.make({ exitCode: 1 });
    },
  } satisfies RuntimeProviderShape;
  const probed = makeAppPlanFixture({
    ...plan,
    services: {
      [web.name]: makeServicePlanFixture({
        ...web,
        healthcheck: {
          ...health,
          startPeriodSeconds: 0,
          timeoutSeconds: seenBy === "timeout" ? 0.1 : 1,
        },
        ...(restart === undefined ? {} : { extensions: { compose: { restart } } }),
      }),
    },
  });
  const timed = await runExitUnderClock(
    waitForServiceReadiness({ provider, plan: probed, services: [web.name] }).pipe(
      Effect.provideService(CommandWarnings, warnings),
      Effect.provide(Events.layerRuntime),
    ),
    seenBy === "watcher" ? "250 millis" : "100 millis",
  );
  return {
    error: readinessError(timed.exit),
    listenerReads,
    warnings: await Effect.runPromise(warnings.list),
  };
};

test.each([
  { name: "a crash", stopped: { status: "exited", exitCode: 4 } },
  { name: "an exit without a code", stopped: { status: "exited" } },
  { name: "a dead container", stopped: { status: "dead" } },
  { name: "a crash under restart: no", stopped: { status: "exited", exitCode: 4 }, restart: "no" },
  {
    name: "a finished command under restart: on-failure",
    stopped: { status: "exited", exitCode: 0 },
    restart: "on-failure",
  },
] as const)("$name is the same error whether a probe or the exit watcher sees it first", async (row) => {
  const restart = "restart" in row ? row.restart : undefined;
  const watched = await stopsWhileProbed("watcher", row.stopped, restart);
  expect(watched.error).toMatchObject({ reason: "not-running", state: row.stopped.status });
  for (const seenBy of ["failed", "timeout"] as const) {
    const probed = await stopsWhileProbed(seenBy, row.stopped, restart);
    expect(JSON.parse(JSON.stringify(probed.error))).toEqual(JSON.parse(JSON.stringify(watched.error)));
    expect(probed.error.message).toBe(watched.error.message);
    expect(probed.listenerReads).toBe(0);
    expect(probed.warnings).toEqual([]);
  }
});

test.each([
  { name: "a running service", current: {}, restart: undefined },
  { name: "restart: always", current: { status: "exited", exitCode: 4 }, restart: "always" },
  { name: "restart: on-failure", current: { status: "exited", exitCode: 4 }, restart: "on-failure" },
  {
    name: "another container's exit",
    current: { containerId: "replacement", status: "exited", exitCode: 4 },
    restart: undefined,
  },
] as const)("an exhausted healthcheck keeps its reason for $name", async ({ current, restart }) => {
  for (const seenBy of ["failed", "timeout"] as const) {
    const { error, warnings } = await stopsWhileProbed(seenBy, current, restart);
    expect(error.reason).toBe(`healthcheck-${seenBy}`);
    expect(warnings).toEqual([]);
  }
});

test("retained sessions transfer to managed ownership even when readiness fails", async () => {
  const scope = await Effect.runPromise(Scope.make());
  let closed = 0;
  const error = new ServiceNotReadyError({
    message: "not ready",
    app: "app",
    service: "web",
    providerId: "lando",
    reason: "not-running",
    remediation: "Read logs",
  });
  const exit = await Effect.runPromiseExit(
    withRetainedSession(
      (publish) => publish("session").pipe(Effect.as("session")),
      () => Effect.fail(error),
      {
        scope,
        close: () =>
          Effect.sync(() => {
            closed++;
          }),
      },
    ),
  );
  expect(readinessError(exit)).toBe(error);
  expect(closed).toBe(0);
  await Effect.runPromise(Scope.close(scope, Exit.void));
  expect(closed).toBe(1);
});
