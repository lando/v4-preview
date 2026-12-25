import { expect, test } from "bun:test";
import { type AppPlan, ServiceName } from "@lando/sdk/schema";
import type { ServiceRuntimeInfo } from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Clock, DateTime, Deferred, Effect, Result, Stream } from "effect";
import { waitForServiceReadiness } from "../../src/operations/service-readiness.ts";
import { guardServiceRunning } from "../../src/operations/service-readiness-error.ts";
import { makeServiceSupervision } from "../../src/operations/service-readiness-supervision.ts";
import { startApp } from "../../src/operations/start.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import * as Events from "../../src/services/event-service.ts";
import { failureOf, runExitUnderClock, successOf } from "../subsystems/healthcheck/support.ts";
import { byTag, makeHarness, plan, web } from "./start-progress-topology-support.ts";

const supervised = (restart: string): AppPlan =>
  makeAppPlanFixture({
    ...plan,
    services: { [web.name]: makeServicePlanFixture({ ...web, extensions: { compose: { restart } } }) },
    primaryService: plan.primaryService,
  });
const targetFor = (plan: AppPlan) => ({
  plan,
  root: plan.root,
  app: { kind: "user", id: plan.id, root: plan.root } as const,
});
const logs = () =>
  Stream.make({
    service: web.name,
    stream: "stderr" as const,
    line: "PASSWORD=hunter2 worker is not installed",
  });

test.each([
  { phase: "warning", changed: { containerId: "replacement" } },
  { phase: "final settlement", changed: { containerId: "replacement" } },
  { phase: "final settlement", changed: { lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(-1)) } },
])("supervision rejects a different incarnation at $phase", async ({ phase, changed }) => {
  const warnings = makeCommandWarnings();
  const initial = {
    app: plan.id,
    service: web.name,
    providerId: plan.provider,
    status: "restarting",
    containerId: "original",
    lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(0)),
    publications: { status: "unknown" },
  } as const;
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      let snapshot = phase === "warning" ? { ...initial, ...changed } : initial;
      const provider = { ...TestRuntimeProvider, inspect: () => Effect.sync(() => snapshot) };
      const target = { provider, plan: supervised("on-failure"), service: web.name };
      const supervision = yield* makeServiceSupervision([{ target, initial }]);
      const row = yield* supervision.wait(
        String(web.name),
        guardServiceRunning(target, initial).pipe(
          Effect.map((runtime) => ({ name: String(web.name), state: "running" as const, runtime, initial })),
        ),
      );
      expect(row.state).toBe("restarting");
      snapshot = { ...initial, ...changed };
      return yield* supervision.finish(target, row);
    }).pipe(
      Effect.provideService(CommandWarnings, warnings),
      Effect.provide(Events.layerRuntime),
      Effect.result,
    ),
  );

  if (!Result.isFailure(result)) throw new Error("Expected readiness to reject the different incarnation");
  expect(result.failure).toMatchObject({ _tag: "ServiceNotReadyError", reason: "not-running" });
  expect(await Effect.runPromise(warnings.list)).toHaveLength(phase === "warning" ? 0 : 1);
});

test.each(["always", "unless-stopped", "on-failure"])(
  "%s supervised exits succeed with a redacted warning",
  async (restart) => {
    const plannedApp = supervised(restart);
    const harness = makeHarness({
      plannedApp,
      logs,
      inspect: (target) =>
        Effect.succeed({
          app: plan.id,
          service: target.service,
          providerId: plan.provider,
          status: "exited" as const,
          exitCode: 17,
          publications: { status: "unknown" },
        }),
    });
    const warnings = makeCommandWarnings();
    const timed = await runExitUnderClock(
      startApp({}, targetFor(plannedApp)).pipe(
        Effect.provide(harness.layer),
        Effect.provideService(CommandWarnings, warnings),
      ),
      "0 seconds",
    );
    expect(successOf(timed.exit).servicesStarted[0]?.state).toBe("restarting");
    expect(byTag(harness.events, "post-start")).toHaveLength(1);
    const emitted = byTag(harness.events, "message.warn");
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.body).toContain("web");
    expect(emitted[0]?.body).toContain("not-running");
    expect(emitted[0]?.body).toContain("exit code 17");
    expect(emitted[0]).toMatchObject({
      code: "LANDO_SERVICE_RESTARTING",
      remediation: "Run `lando logs -s web`.",
    });
    expect(emitted[0]?.body).not.toContain("hunter2");
    expect(await Effect.runPromise(warnings.list)).toMatchObject([
      { code: "LANDO_SERVICE_RESTARTING", context: { exitCode: "17" } },
    ]);
  },
);

test("a restart warning quotes a short tail that keeps the fatal line's head", async () => {
  const plannedApp = supervised("always");
  const fatal = `FATAL worker cannot open its queue ${"q".repeat(400)}`;
  const harness = makeHarness({
    plannedApp,
    logs: () =>
      Stream.fromIterable(
        [fatal, ...Array.from({ length: 60 }, (_, index) => `shutdown ${index} ${"s".repeat(300)}`)].map(
          (line) => ({ service: web.name, stream: "stderr" as const, line }),
        ),
      ),
    inspect: (target) =>
      Effect.succeed({
        app: plan.id,
        service: target.service,
        providerId: plan.provider,
        status: "exited" as const,
        exitCode: 17,
        publications: { status: "unknown" },
      }),
  });
  const warnings = makeCommandWarnings();
  const timed = await runExitUnderClock(
    startApp({}, targetFor(plannedApp)).pipe(
      Effect.provide(harness.layer),
      Effect.provideService(CommandWarnings, warnings),
    ),
    "0 seconds",
  );

  expect(successOf(timed.exit).servicesStarted[0]?.state).toBe("restarting");
  const [warning] = await Effect.runPromise(warnings.list);
  const tail = warning?.context?.logTail ?? "";
  expect(tail.length).toBeLessThanOrEqual(600);
  expect(tail.split("\n").length).toBeLessThanOrEqual(5);
  expect(tail).toContain(fatal.slice(0, 200));
  expect(warning?.message.endsWith(tail)).toBe(true);
});

test.each([undefined, "no", "on-failure"])(
  "unsupervised exit (%s) still fails with ServiceNotReadyError",
  async (restart) => {
    const plannedApp = restart === undefined ? plan : supervised(restart);
    const provider = {
      ...TestRuntimeProvider,
      logs,
      inspect: (target: Parameters<typeof TestRuntimeProvider.inspect>[0]) =>
        Effect.succeed({
          app: plan.id,
          service: target.service,
          providerId: plan.provider,
          status: "exited" as const,
          exitCode: restart === "on-failure" ? 0 : 17,
          publications: { status: "unknown" as const },
        }),
    };
    const timed = await runExitUnderClock(
      waitForServiceReadiness({ provider, plan: plannedApp, services: [web.name] }),
      "0 seconds",
    );
    expect(failureOf(timed.exit)).toMatchObject({
      _tag: "ServiceNotReadyError",
      reason: "not-running",
      exitCode: restart === "on-failure" ? 0 : 17,
    });
  },
);

test.each(["unknown", "exited"] as const)(
  "supervision does not invent an exit for %s without terminal evidence",
  async (status) => {
    const provider = {
      ...TestRuntimeProvider,
      inspect: () =>
        Effect.succeed({
          app: plan.id,
          service: web.name,
          providerId: plan.provider,
          status,
          publications: { status: "unknown" as const },
        }),
    };
    const timed = await runExitUnderClock(
      waitForServiceReadiness({
        provider,
        plan: supervised("always"),
        services: [web.name],
      }),
      "0 seconds",
    );
    expect(failureOf(timed.exit)).toMatchObject({ _tag: "ServiceNotReadyError", reason: "not-running" });
  },
);

test("a supervised crash loop stops its healthcheck wait on the first exit", async () => {
  const plannedApp = supervised("unless-stopped");
  const checked = {
    ...plannedApp,
    services: {
      [web.name]: {
        ...web,
        extensions: { compose: { restart: "unless-stopped" } },
        healthcheck: {
          kind: "command" as const,
          command: ["check"],
          startPeriodSeconds: 90,
          intervalSeconds: 10,
          timeoutSeconds: 5,
          retries: 5,
        },
      },
    },
  };
  const harness = makeHarness({
    plannedApp: checked,
    logs,
    inspect: (target) =>
      Effect.map(Clock.currentTimeMillis, (now) => ({
        app: plan.id,
        service: target.service,
        providerId: plan.provider,
        publications: { status: "unknown" as const },
        containerId: "worker",
        lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(0)),
        ...(now >= 250 ? { status: "exited" as const, exitCode: 7 } : { status: "running" as const }),
      })),
    exec: () => Effect.never,
  });
  const timed = await runExitUnderClock(
    startApp({}, targetFor(checked)).pipe(Effect.provide(harness.layer)),
    "250 millis",
  );
  expect(successOf(timed.exit).servicesStarted[0]?.state).toBe("restarting");
  expect(timed.elapsedMs).toBe(250);
  expect(byTag(harness.events, "message.warn")).toHaveLength(1);
});

test.each(["failed", "timeout"] as const)("supervised exhausted healthcheck (%s) is fatal", async (mode) => {
  const checked = {
    ...plan,
    services: {
      [web.name]: {
        ...web,
        extensions: { compose: { restart: "always" } },
        healthcheck: {
          kind: "command" as const,
          command: ["check"],
          intervalSeconds: 1,
          timeoutSeconds: 1,
          retries: 1,
        },
      },
    },
  };
  const probing = Deferred.makeUnsafe<void>();
  const warnings = makeCommandWarnings();
  const harness = makeHarness({
    plannedApp: checked,
    logs,
    exec: () =>
      Deferred.succeed(probing, undefined).pipe(
        Effect.andThen(
          mode === "timeout" ? Effect.never : Effect.succeed({ exitCode: 1, stdout: "", stderr: "" }),
        ),
      ),
  });
  const timed = await runExitUnderClock(
    startApp({}, targetFor(checked)).pipe(
      Effect.provide(harness.layer),
      Effect.provideService(CommandWarnings, warnings),
    ),
    "1 second",
    Deferred.await(probing),
  );
  expect(failureOf(timed.exit)).toMatchObject({
    _tag: "ServiceNotReadyError",
    reason: `healthcheck-${mode}`,
  });
  expect(await Effect.runPromise(warnings.list)).toEqual([]);
  expect(byTag(harness.events, "message.warn")).toEqual([]);
});

test.each(["running", "restarting"] as const)(
  "a supervised restart observed as %s while a sibling waits warns once",
  async (status) => {
    const slow = ServiceName.make("slow");
    const plannedApp = {
      ...supervised("always"),
      services: { ...supervised("always").services, [slow]: { ...web, name: slow } },
    };
    const harness = makeHarness();
    const provider = {
      ...TestRuntimeProvider,
      logs,
      inspect: (target: Parameters<typeof TestRuntimeProvider.inspect>[0]) =>
        Effect.map(Clock.currentTimeMillis, (now) => ({
          app: plan.id,
          service: target.service,
          providerId: plan.provider,
          status: target.service === web.name && now >= 250 ? status : ("running" as const),
          publications: { status: "unknown" as const },
          containerId: "container",
          lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(target.service === web.name ? now : 0)),
        })),
    };
    const timed = await runExitUnderClock(
      waitForServiceReadiness({ provider, plan: plannedApp, services: [web.name, slow] }).pipe(
        Effect.provide(harness.layer),
      ),
      "2 seconds",
    );
    expect(successOf(timed.exit).map((row) => row.state)).toEqual(["restarting", "running"]);
    expect(byTag(harness.events, "message.warn")).toHaveLength(1);
  },
);

test("a missed restart reported by restartCount warns with the count", async () => {
  const plannedApp = supervised("always");
  const warnings = makeCommandWarnings();
  const harness = makeHarness({ plannedApp, logs });
  const provider = {
    ...TestRuntimeProvider,
    logs,
    inspect: (target: Parameters<typeof TestRuntimeProvider.inspect>[0]) =>
      Effect.map(Clock.currentTimeMillis, (now) => ({
        app: plan.id,
        service: target.service,
        providerId: plan.provider,
        publications: { status: "unknown" as const },
        containerId: "worker",
        lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(0)),
        restartCount: now >= 250 ? 1 : 0,
        status: "running" as const,
      })),
  } satisfies Parameters<typeof waitForServiceReadiness>[0]["provider"];
  const timed = await runExitUnderClock(
    waitForServiceReadiness({ provider, plan: plannedApp, services: [web.name] }).pipe(
      Effect.provide(harness.layer),
      Effect.provideService(CommandWarnings, warnings),
    ),
    "2 seconds",
  );
  expect(successOf(timed.exit).map((row) => row.state)).toEqual(["restarting"]);
  const [warning] = await Effect.runPromise(warnings.list);
  expect(warning).toMatchObject({
    code: "LANDO_SERVICE_RESTARTING",
    context: { restartCount: "1" },
  });
  expect(warning?.message).toContain("restart count 1");
});

test("a timestamp-proven missed restart warns with its observed restart count even when unchanged", async () => {
  const plannedApp = supervised("always");
  const warnings = makeCommandWarnings();
  const harness = makeHarness({ plannedApp, logs });
  const provider = {
    ...TestRuntimeProvider,
    logs,
    inspect: (target: Parameters<typeof TestRuntimeProvider.inspect>[0]) =>
      Effect.map(Clock.currentTimeMillis, (now) => ({
        app: plan.id,
        service: target.service,
        providerId: plan.provider,
        publications: { status: "unknown" as const },
        containerId: "worker",
        lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(now >= 250 ? 250 : 0)),
        restartCount: 0,
        status: "running" as const,
      })),
  } satisfies Parameters<typeof waitForServiceReadiness>[0]["provider"];
  const timed = await runExitUnderClock(
    waitForServiceReadiness({ provider, plan: plannedApp, services: [web.name] }).pipe(
      Effect.provide(harness.layer),
      Effect.provideService(CommandWarnings, warnings),
    ),
    "2 seconds",
  );
  expect(successOf(timed.exit).map((row) => row.state)).toEqual(["restarting"]);
  const [warning] = await Effect.runPromise(warnings.list);
  expect(warning).toMatchObject({
    code: "LANDO_SERVICE_RESTARTING",
    context: { restartCount: "0" },
  });
  expect(warning?.message).not.toContain("restart count");
});

test("an unexpected missed restart under restart: no fails readiness", async () => {
  const plannedApp = supervised("no");
  const provider = {
    ...TestRuntimeProvider,
    inspect: (target: Parameters<typeof TestRuntimeProvider.inspect>[0]) =>
      Effect.map(Clock.currentTimeMillis, (now) => ({
        app: plan.id,
        service: target.service,
        providerId: plan.provider,
        publications: { status: "unknown" as const },
        containerId: "worker",
        lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(0)),
        restartCount: now >= 250 ? 1 : 0,
        status: "running" as const,
      })),
  } satisfies Parameters<typeof waitForServiceReadiness>[0]["provider"];
  const timed = await runExitUnderClock(
    waitForServiceReadiness({ provider, plan: plannedApp, services: [web.name] }),
    "2 seconds",
  );
  expect(failureOf(timed.exit)).toMatchObject({
    _tag: "ServiceNotReadyError",
    reason: "not-running",
    state: "running",
    lastStatus: expect.stringContaining("restarted"),
  });
});

test("an unexpected exit under restart: no fails with exit evidence", async () => {
  const plannedApp = supervised("no");
  const provider = {
    ...TestRuntimeProvider,
    inspect: (target: Parameters<typeof TestRuntimeProvider.inspect>[0]) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        const base = {
          app: plan.id,
          service: target.service,
          providerId: plan.provider,
          publications: { status: "unknown" as const },
          containerId: "worker",
          lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(0)),
          restartCount: now >= 250 ? 1 : 0,
        };
        return now >= 250
          ? { ...base, status: "exited" as const, exitCode: 17 }
          : { ...base, status: "running" as const };
      }),
  } satisfies Parameters<typeof waitForServiceReadiness>[0]["provider"];
  const timed = await runExitUnderClock(
    waitForServiceReadiness({ provider, plan: plannedApp, services: [web.name] }),
    "2 seconds",
  );
  expect(failureOf(timed.exit)).toMatchObject({
    _tag: "ServiceNotReadyError",
    reason: "not-running",
    exitCode: 17,
    lastStatus: expect.stringContaining("restarted"),
  });
});

test.each(["failed", "timeout"] as const)(
  "a supervised exhausted healthcheck (%s) stays fatal when the container restarted meanwhile",
  async (mode) => {
    const failureAt = mode === "timeout" ? 900 : 400;
    const plannedApp = {
      ...supervised("always"),
      services: {
        [web.name]: {
          ...web,
          extensions: { compose: { restart: "always" } },
          healthcheck: {
            kind: "command" as const,
            command: ["check"],
            intervalSeconds: 1,
            timeoutSeconds: mode === "timeout" ? 0.9 : 5,
            retries: 1,
          },
        },
      },
    };
    const harness = makeHarness({ plannedApp, logs });
    const warnings = makeCommandWarnings();
    const probing = Deferred.makeUnsafe<void>();
    const provider = {
      ...TestRuntimeProvider,
      logs,
      inspect: (target: Parameters<typeof TestRuntimeProvider.inspect>[0]) =>
        Effect.map(Clock.currentTimeMillis, (now) => ({
          app: plan.id,
          service: target.service,
          providerId: plan.provider,
          publications: { status: "unknown" as const },
          containerId: "worker",
          lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(0)),
          restartCount: now >= failureAt ? 1 : 0,
          status: "running" as const,
        })),
      exec: () =>
        Deferred.succeed(probing, undefined).pipe(
          Effect.andThen(
            mode === "timeout"
              ? Effect.never
              : Effect.sleep("400 millis").pipe(Effect.as({ exitCode: 1, stdout: "", stderr: "" })),
          ),
        ),
    } satisfies Parameters<typeof waitForServiceReadiness>[0]["provider"];
    const timed = await runExitUnderClock(
      waitForServiceReadiness({ provider, plan: plannedApp, services: [web.name] }).pipe(
        Effect.provide(harness.layer),
        Effect.provideService(CommandWarnings, warnings),
      ),
      `${failureAt} millis`,
      Deferred.await(probing),
    );
    expect(failureOf(timed.exit)).toMatchObject({
      _tag: "ServiceNotReadyError",
      reason: `healthcheck-${mode}`,
    });
    expect(await Effect.runPromise(warnings.list)).toEqual([]);
  },
);

test("on-failure rejects an exited-zero fresh observation before warning after a restart-count jump", async () => {
  const warnings = makeCommandWarnings();
  const initial = {
    app: plan.id,
    service: web.name,
    providerId: plan.provider,
    status: "running" as const,
    containerId: "worker",
    lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(1_000)),
    restartCount: 0,
    publications: { status: "unknown" as const },
  };
  const missed = { ...initial, restartCount: 1 };
  const exitedZero = { ...missed, status: "exited" as const, exitCode: 0 };
  const provider = { ...TestRuntimeProvider, inspect: () => Effect.succeed(exitedZero) };
  const target = { provider, plan: supervised("on-failure"), service: web.name };
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const supervision = yield* makeServiceSupervision([{ target, initial }]);
      return yield* Effect.result(
        supervision.wait(
          String(web.name),
          guardServiceRunning(target, missed, initial).pipe(
            Effect.map((runtime) => ({
              name: String(web.name),
              state: "running" as const,
              runtime,
              initial,
            })),
          ),
        ),
      );
    }).pipe(Effect.provideService(CommandWarnings, warnings), Effect.provide(Events.layerRuntime)),
  );
  expect(outcome).toMatchObject({
    failure: {
      _tag: "ServiceNotReadyError",
      service: web.name,
      reason: "not-running",
      exitCode: 0,
      state: "exited",
    },
  });
  expect(await Effect.runPromise(warnings.list)).toEqual([]);
});

test("on-failure rejects an exited-zero fresh observation at final settlement", async () => {
  const warnings = makeCommandWarnings();
  const initial = {
    app: plan.id,
    service: web.name,
    providerId: plan.provider,
    status: "running" as const,
    containerId: "worker",
    lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(1_000)),
    restartCount: 0,
    publications: { status: "unknown" as const },
  };
  const missed = { ...initial, restartCount: 1 };
  let snapshot: ServiceRuntimeInfo = missed;
  const provider = { ...TestRuntimeProvider, inspect: () => Effect.sync(() => snapshot) };
  const target = { provider, plan: supervised("on-failure"), service: web.name };
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const supervision = yield* makeServiceSupervision([{ target, initial }]);
      const row = yield* supervision.wait(
        String(web.name),
        guardServiceRunning(target, missed, initial).pipe(
          Effect.map((runtime) => ({ name: String(web.name), state: "running" as const, runtime, initial })),
        ),
      );
      expect(row.state).toBe("restarting");
      snapshot = { ...missed, status: "exited" as const, exitCode: 0 };
      return yield* Effect.result(supervision.finish(target, row));
    }).pipe(Effect.provideService(CommandWarnings, warnings), Effect.provide(Events.layerRuntime)),
  );
  expect(outcome).toMatchObject({
    failure: {
      _tag: "ServiceNotReadyError",
      service: web.name,
      reason: "not-running",
      exitCode: 0,
      state: "exited",
    },
  });
  expect(await Effect.runPromise(warnings.list)).toHaveLength(1);
});

test.each([
  { restart: "always", fresh: { status: "created" as const }, fails: false },
  { restart: "always", fresh: { status: "paused" as const }, fails: false },
  { restart: "always", fresh: { status: "unknown" as const }, fails: false },
  { restart: "always", fresh: { status: "exited" as const }, fails: false },
  { restart: "always", fresh: { status: "dead" as const }, fails: false },
  { restart: "on-failure", fresh: { status: "exited" as const, exitCode: 3 }, fails: false },
  { restart: "on-failure", fresh: { status: "exited" as const }, fails: true },
  { restart: "on-failure", fresh: { status: "dead" as const }, fails: true },
])("final settlement under $restart with a fresh $fresh.status observation fails=$fails", async (input) => {
  const warnings = makeCommandWarnings();
  const initial = {
    app: plan.id,
    service: web.name,
    providerId: plan.provider,
    status: "running" as const,
    containerId: "worker",
    lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(1_000)),
    restartCount: 0,
    publications: { status: "unknown" as const },
  };
  const missed = { ...initial, restartCount: 1 };
  let snapshot: ServiceRuntimeInfo = missed;
  const provider = { ...TestRuntimeProvider, inspect: () => Effect.sync(() => snapshot) };
  const target = { provider, plan: supervised(input.restart), service: web.name };
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const supervision = yield* makeServiceSupervision([{ target, initial }]);
      const row = yield* supervision.wait(
        String(web.name),
        guardServiceRunning(target, missed, initial).pipe(
          Effect.map((runtime) => ({
            name: String(web.name),
            state: "running" as const,
            runtime,
            initial,
          })),
        ),
      );
      expect(row.state).toBe("restarting");
      snapshot = { ...missed, ...input.fresh };
      return yield* Effect.result(supervision.finish(target, row));
    }).pipe(Effect.provideService(CommandWarnings, warnings), Effect.provide(Events.layerRuntime)),
  );
  if (input.fails)
    expect(outcome).toMatchObject({ failure: { _tag: "ServiceNotReadyError", reason: "not-running" } });
  else expect(Result.isSuccess(outcome)).toBe(true);
});

test("a settled restarting row is not inspected again while a sibling waits", async () => {
  const slow = ServiceName.make("slow");
  const plannedApp = {
    ...supervised("always"),
    services: { ...supervised("always").services, [slow]: { ...web, name: slow } },
  };
  const harness = makeHarness();
  let webLogReads = 0;
  const provider = {
    ...TestRuntimeProvider,
    logs: (target: Parameters<typeof TestRuntimeProvider.logs>[0]) => {
      if (target.service === web.name) webLogReads += 1;
      return logs();
    },
    inspect: (target: Parameters<typeof TestRuntimeProvider.inspect>[0]) =>
      Effect.map(Clock.currentTimeMillis, (now) => ({
        app: plan.id,
        service: target.service,
        providerId: plan.provider,
        status: "running" as const,
        publications: { status: "unknown" as const },
        containerId: "container",
        // web crash-loops: every tick observes a newer run of the same container.
        lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(target.service === web.name ? now : 0)),
      })),
  };
  const timed = await runExitUnderClock(
    waitForServiceReadiness({ provider, plan: plannedApp, services: [web.name, slow] }).pipe(
      Effect.provide(harness.layer),
    ),
    "2 seconds",
  );
  expect(successOf(timed.exit).map((row) => row.state)).toEqual(["restarting", "running"]);
  expect(webLogReads).toBe(1);
});
