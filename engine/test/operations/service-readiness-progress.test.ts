import { expect, test } from "bun:test";
import { mergeFailure } from "@lando/sdk/command-result";
import { ExecutionSessionClosedError, HealthcheckError } from "@lando/sdk/errors";
import { ServiceName } from "@lando/sdk/schema";
import type { RuntimeProviderShape, ServiceRuntimeInfo } from "@lando/sdk/services";
import { makeTestRuntimeProvider } from "@lando/sdk/test";
import { Cause, DateTime, Effect, Exit, Fiber, Stream } from "effect";
import { TestClock } from "effect/testing";
import { waitForServiceReadiness } from "../../src/operations/service-readiness.ts";
import { startReadinessTreeId } from "../../src/operations/start-progress.ts";
import type { HealthcheckRunner } from "../../src/subsystems/healthcheck/runner-factory.ts";
import { byTag, makeHarness, plan, web } from "./start-progress-topology-support.ts";

const check = {
  kind: "command" as const,
  command: ["check"],
  intervalSeconds: 1,
  timeoutSeconds: 5,
  retries: 2,
};
const running: RuntimeProviderShape["inspect"] = (target) =>
  Effect.succeed({
    app: plan.id,
    service: target.service,
    providerId: plan.provider,
    status: "running",
    publications: { status: "unknown" as const },
    lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(-10_000)),
  });

test("a mixed probe failure cannot hide session closure behind ordinary readiness diagnostics", async () => {
  const closed = new ExecutionSessionClosedError({ message: "Closed.", remediation: "Open a session." });
  const error = new HealthcheckError({ service: web.name, message: "Probe failed.", remediation: "Retry." });
  const harness = makeHarness();
  const exit = await Effect.runPromiseExit(
    waitForServiceReadiness({
      provider: { ...makeTestRuntimeProvider(), inspect: running },
      plan: { ...plan, services: { [web.name]: { ...web, healthcheck: check } } },
      services: [web.name],
      runner: { run: () => Effect.failCause(mergeFailure(Cause.fail(error), Cause.fail(closed), "cleanup")) },
    }).pipe(Effect.provide(harness.layer)),
  );
  if (Exit.isSuccess(exit)) throw new Error("Expected refusal");
  expect(exit.cause.reasons.some((reason) => Cause.isFailReason(reason) && reason.error === closed)).toBe(
    true,
  );
});

test.each([false, true])(
  "instant readiness does not emit a task tree (healthcheck=%s)",
  async (healthcheck) => {
    const harness = makeHarness();
    const planned = {
      ...plan,
      services: { [web.name]: { ...web, ...(healthcheck ? { healthcheck: check } : {}) } },
    };
    const provider = makeTestRuntimeProvider();
    await Effect.runPromise(Effect.scoped(provider.apply(planned, { reconcile: true })));
    await Effect.runPromise(
      waitForServiceReadiness({
        provider: { ...provider, inspect: running },
        plan: planned,
        services: [web.name],
      }).pipe(Effect.provide(harness.layer), Effect.provide(TestClock.layer())),
    );
    expect(byTag(harness.events, "task.tree.start")).toEqual([]);
    expect(byTag(harness.events, "task.start")).toEqual([]);
  },
);

test("delayed readiness keeps failed credentials unhealthy despite a green liveness probe", async () => {
  const slow = ServiceName.make("slow");
  const planned = {
    ...plan,
    services: {
      [web.name]: { ...web, healthcheck: check },
      [slow]: { ...web, name: slow, healthcheck: check },
    },
  };
  const harness = makeHarness();
  const parentId = startReadinessTreeId(String(plan.id));
  const runner: HealthcheckRunner = {
    run: (_check, _app, service) =>
      Effect.sleep(service === slow ? "2 seconds" : "1 second").pipe(
        Effect.as({ healthy: true, service, attempts: 1 }),
      ),
  };
  await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        waitForServiceReadiness({
          provider: { ...makeTestRuntimeProvider(), inspect: running },
          plan: planned,
          services: [web.name, slow],
          credentialUnready: new Set([slow]),
          runner,
        }),
      );
      yield* TestClock.adjust("100 millis");
      expect(byTag(harness.events, "task.tree.start")).toMatchObject([
        {
          parentId,
          children: [
            { id: `${parentId}:web`, label: "Wait for web" },
            { id: `${parentId}:slow`, label: "Wait for slow" },
          ],
        },
      ]);
      yield* TestClock.adjust("900 millis");
      expect(byTag(harness.events, "task.complete").map((event) => event.taskId)).toEqual([
        `${parentId}:web`,
      ]);
      expect(byTag(harness.events, "task.tree.complete")).toEqual([]);
      yield* TestClock.adjust("1 second");
      expect((yield* Fiber.join(fiber)).map(({ state }) => state)).toEqual(["ready", "unhealthy"]);
    }).pipe(Effect.provide(harness.layer), Effect.provide(TestClock.layer())),
  );
  expect(byTag(harness.events, "task.tree.complete")).toMatchObject([
    { parentId, succeeded: 2, failed: 0, summary: expect.stringContaining("credentials unavailable") },
  ]);
});

test("an exit during a healthcheck reports the readiness reason and stopped exit evidence in progress", async () => {
  const harness = makeHarness();
  let exited = false;
  const provider = {
    ...makeTestRuntimeProvider(),
    inspect: (target) =>
      exited
        ? Effect.succeed({
            app: plan.id,
            service: target.service,
            providerId: plan.provider,
            status: "exited" as const,
            publications: { status: "unknown" },
            exitCode: 17,
          })
        : running(target),
    exec: () => Effect.never,
    logs: () => Stream.make({ service: web.name, stream: "stderr", line: "failed startup" }),
  } satisfies RuntimeProviderShape;
  const planned = { ...plan, services: { [web.name]: { ...web, healthcheck: check } } };
  await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        Effect.exit(waitForServiceReadiness({ provider, plan: planned, services: [web.name] })),
      );
      yield* TestClock.adjust("100 millis");
      exited = true;
      yield* TestClock.adjust("150 millis");
      yield* Fiber.join(fiber);
    }).pipe(Effect.provide(harness.layer), Effect.provide(TestClock.layer())),
  );
  const parentId = startReadinessTreeId(String(plan.id));
  expect(byTag(harness.events, "task.fail")).toMatchObject([
    {
      taskId: `${parentId}:web`,
      summary: "web: not-running",
      exitCode: 17,
      remediation: expect.stringContaining("lando logs -s web"),
    },
  ]);
  expect(byTag(harness.events, "task.tree.complete")).toMatchObject([{ succeeded: 0, failed: 1 }]);
});

test("delayed readiness narrates a parked service as parked and never calls the app ready", async () => {
  const slow = ServiceName.make("slow");
  const planned = {
    ...plan,
    services: {
      [web.name]: { ...web, parked: true as const },
      [slow]: { ...web, name: slow, healthcheck: check },
    },
  };
  const harness = makeHarness();
  const parentId = startReadinessTreeId(String(plan.id));
  const runner: HealthcheckRunner = {
    run: (_check, _app, service) =>
      Effect.sleep("1 second").pipe(Effect.as({ healthy: true, service, attempts: 1 })),
  };
  const provider = {
    ...makeTestRuntimeProvider(),
    inspect: (target) =>
      target.service === web.name
        ? Effect.succeed<ServiceRuntimeInfo>({
            app: plan.id,
            service: target.service,
            providerId: plan.provider,
            status: "running",
            parked: true,
            publications: { status: "unknown" },
            // Started just now, so its wait outlasts the 100 ms before the tree opens.
            lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(0)),
          })
        : running(target),
  } satisfies RuntimeProviderShape;
  await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        waitForServiceReadiness({ provider, plan: planned, services: [web.name, slow], runner }),
      );
      yield* TestClock.adjust("3 seconds");
      yield* Fiber.join(fiber);
    }).pipe(Effect.provide(harness.layer), Effect.provide(TestClock.layer())),
  );
  const rows = byTag(harness.events, "task.complete");
  expect(rows.find((row) => row.taskId === `${parentId}:web`)).toMatchObject({
    summary: "web (running, parked)",
  });
  expect(rows.every((row) => row.outcome === undefined)).toBe(true);
  expect(byTag(harness.events, "task.tree.complete")).toMatchObject([
    { parentId, succeeded: 2, failed: 0, summary: `${plan.name} checked; parked services` },
  ]);
});
