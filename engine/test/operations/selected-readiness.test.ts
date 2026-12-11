import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { type AppPlan, ServiceName, type ServiceRunObservation } from "@lando/sdk/schema";
import {
  RouterService,
  type RuntimeProviderShape,
  type ServiceRuntimeFields,
  type ServiceRuntimeInfo,
} from "@lando/sdk/services";
import {
  TestRouterService,
  TestRuntimeProvider,
  makeAppPlanFixture,
  makeServicePlanFixture,
} from "@lando/sdk/test";
import { DateTime, Effect, Layer } from "effect";
import { infoApp } from "../../src/operations/info.ts";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { waitForServiceReadiness } from "../../src/operations/service-readiness.ts";
import { startApp } from "../../src/operations/start.ts";
import { failureOf, runExitUnderClock, successOf } from "../subsystems/healthcheck/support.ts";
import { byTag, makeHarness, plan, web } from "./start-progress-topology-support.ts";

const target = { root: plan.root, plan, app: { kind: "user", id: plan.id, root: plan.root } as const };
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
const jobPlan = (): AppPlan => {
  const consumer = ServiceName.make("consumer");
  return makeAppPlanFixture({
    ...plan,
    services: {
      [web.name]: makeServicePlanFixture({
        ...web,
        healthcheck: {
          kind: "command",
          command: ["check"],
          intervalSeconds: 10,
          timeoutSeconds: 1,
          retries: 1,
        },
      }),
      [consumer]: makeServicePlanFixture({
        ...web,
        name: consumer,
        dependsOn: [{ service: web.name, condition: "service_completed_successfully", required: true }],
      }),
    },
    primaryService: plan.primaryService,
  });
};

test("selected info preserves full-plan completion intent without inspecting unrelated services", async () => {
  // Given a successful job whose completion intent comes from its consumer.
  const plannedApp = jobPlan();
  const inspected: string[] = [];
  const harness = makeHarness({
    plannedApp,
    inspect: ({ service }) =>
      Effect.sync(() => {
        inspected.push(String(service));
        return runtime({ service, status: "exited" as const, exitCode: 0 });
      }),
  });
  try {
    // When info is requested for the full app and then only the job.
    const [full, selected] = await Effect.runPromise(
      Effect.gen(function* () {
        const full = yield* infoApp({}, { ...target, plan: plannedApp });
        inspected.length = 0;
        const selected = yield* infoApp({ services: [web.name] }, { ...target, plan: plannedApp });
        return [full, selected] as const;
      }).pipe(Effect.provide(harness.layer)),
    );
    // Then selection changes only the output scope, not job classification.
    expect(full.services.find((row) => row.service === web.name)?.status).toBe("completed");
    expect(selected.services).toHaveLength(1);
    expect(selected.services[0]?.status).toBe("completed");
    expect(inspected).toEqual([String(web.name)]);
  } finally {
    rmSync(harness.userDataRoot, { recursive: true, force: true });
  }
});

test.each([0, 1])("completion-intent services require verified exit 0 (actual %s)", async (exitCode) => {
  const provider = {
    ...TestRuntimeProvider,
    inspect: () => Effect.succeed(runtime({ status: "exited" as const, exitCode })),
    exec: () => Effect.die("Jobs must not execute healthchecks"),
  } satisfies RuntimeProviderShape;
  const timed = await runExitUnderClock(
    waitForServiceReadiness({ provider, plan: jobPlan(), services: [web.name] }),
    "0 seconds",
  );
  if (exitCode === 0) expect(successOf(timed.exit)[0]?.state).toBe("completed");
  else
    expect(failureOf(timed.exit)).toMatchObject({
      _tag: "ServiceNotReadyError",
      reason: "not-running",
      exitCode: 1,
    });
});

test.each(["restart", "rebuild"] as const)(
  "selected %s preserves completion intent from the full plan",
  async (operation) => {
    const base = jobPlan();
    const plannedApp = makeAppPlanFixture({
      ...base,
      router: { enabled: true },
      routes: [
        {
          hostname: "job.example.test",
          scheme: "https",
          priority: 2,
          service: web.name,
          backend: { service: web.name, protocol: "http", port: 3000 },
        },
      ],
      primaryService: base.primaryService,
    });
    const harness = makeHarness({
      plannedApp,
      onApply: (_applied, options) => {
        expect(options?.completionPlan?.services[ServiceName.make("consumer")]?.dependsOn).toEqual([
          { service: web.name, condition: "service_completed_successfully", required: true },
        ]);
      },
      inspect: () => Effect.succeed(runtime({ status: "exited" as const, exitCode: 0 })),
      exec: () => Effect.die("Jobs must not execute healthchecks"),
    });
    const selected = { ...target, plan: plannedApp };
    const effect =
      operation === "restart"
        ? restartApp({ services: [web.name] }, selected)
        : rebuildApp({ services: [web.name] }, selected);
    const timed = await runExitUnderClock(
      effect.pipe(
        Effect.provide(
          Layer.succeed(RouterService, {
            ...TestRouterService,
            status: Effect.succeed({
              state: "running" as const,
              configuredApps: [plannedApp.id],
              authorities: [{ scheme: "https" as const, hostname: "job.example.test", port: 443 }],
            }),
          }),
        ),
        Effect.provide(harness.layer),
      ),
      "0 seconds",
    );
    const rows = successOf(timed.exit).servicesStarted;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.state).toBe("completed");
    expect(rows[0]?.connections.map((connection) => connection.state)).toEqual(["inactive", "inactive"]);
    expect(rows[0]?.routes).toMatchObject([{ host: "job.example.test", state: "inactive" }]);
  },
);

test.each([
  ["a job another service waits on", true, false],
  ["a service nothing waits on", false, true],
] as const)(
  "a selected start of %s whose command exits offers --park only when the full plan allows parking it",
  async (_label, waitedOn, offered) => {
    // Given web exits with code 1 once applied; with waitedOn, consumer waits for web to complete.
    const full = jobPlan();
    const plannedApp: AppPlan = waitedOn
      ? full
      : {
          ...full,
          services: Object.fromEntries(
            Object.entries(full.services).filter(([name]) => name === String(web.name)),
          ),
        };
    let applied = false;
    const harness = makeHarness({
      plannedApp,
      onApply: () => {
        applied = true;
      },
      inspect: () => Effect.succeed(runtime(applied ? { status: "exited" as const, exitCode: 1 } : {})),
    });
    // When only web starts.
    const timed = await runExitUnderClock(
      startApp({ services: [web.name] }, { ...target, plan: plannedApp }).pipe(
        Effect.provideService(RouterService, TestRouterService),
        Effect.provide(harness.layer),
      ),
      "0 seconds",
    );
    // Then parking is offered only where `lando start -s web --park` would not refuse it.
    expect(failureOf(timed.exit)).toMatchObject({
      _tag: "ServiceNotReadyError",
      reason: "not-running",
      remediation: offered
        ? expect.stringContaining("lando start -s web --park")
        : expect.not.stringContaining("--park"),
    });
  },
);

test.each(["restart", "rebuild"] as const)(
  "selected %s retains applied services on readiness failure",
  async (operation) => {
    let applied = false;
    let destroyed = 0;
    let stopped = 0;
    const harness = makeHarness({
      onApply: () => {
        applied = true;
      },
      onDestroy: () => {
        destroyed++;
      },
      onStop: () => {
        stopped++;
      },
      inspect: () => Effect.succeed(runtime(applied ? { status: "exited" as const, exitCode: 19 } : {})),
    });
    const effect =
      operation === "restart"
        ? restartApp({ services: [web.name] }, target)
        : rebuildApp({ services: [web.name] }, target);
    const timed = await runExitUnderClock(effect.pipe(Effect.provide(harness.layer)), "0 seconds");
    expect(failureOf(timed.exit)).toMatchObject({
      _tag: "ServiceNotReadyError",
      reason: "not-running",
      exitCode: 19,
    });
    expect(destroyed).toBe(0);
    expect(stopped).toBe(1);
    expect(byTag(harness.events, operation === "restart" ? "post-restart" : "post-rebuild")).toHaveLength(0);
  },
);
