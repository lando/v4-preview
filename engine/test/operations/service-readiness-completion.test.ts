import { expect, test } from "bun:test";
import { ServiceName } from "@lando/sdk/schema";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { Clock, DateTime, Effect } from "effect";
import { waitForServiceReadiness } from "../../src/operations/service-readiness.ts";
import { failureOf, runExitUnderClock, successOf } from "../subsystems/healthcheck/support.ts";
import { plan, web } from "./start-progress-topology-support.ts";

test.each(["always", "unless-stopped", "on-failure"])(
  "completion intent stays strict with %s restart policy",
  async (restart) => {
    const dependent = ServiceName.make("dependent");
    const plannedApp = {
      ...plan,
      services: {
        [web.name]: { ...web, extensions: { compose: { restart } } },
        [dependent]: {
          ...web,
          name: dependent,
          dependsOn: [
            {
              service: web.name,
              condition: "service_completed_successfully" as const,
              required: true,
            },
          ],
        },
      },
    };
    const provider = {
      ...TestRuntimeProvider,
      inspect: () =>
        Effect.succeed({
          app: plan.id,
          service: web.name,
          providerId: plan.provider,
          status: "exited" as const,
          publications: { status: "unknown" as const },
          exitCode: 7,
        }),
    };
    const timed = await runExitUnderClock(
      waitForServiceReadiness({ provider, plan: plannedApp, services: [web.name] }),
      "0 seconds",
    );
    expect(failureOf(timed.exit)).toMatchObject({
      _tag: "ServiceNotReadyError",
      reason: "not-running",
      exitCode: 7,
    });
    const successful = {
      ...provider,
      inspect: () =>
        Effect.succeed({
          app: plan.id,
          service: web.name,
          providerId: plan.provider,
          status: "exited" as const,
          publications: { status: "unknown" as const },
          exitCode: 0,
        }),
    };
    const completed = await runExitUnderClock(
      waitForServiceReadiness({ provider: successful, plan: plannedApp, services: [web.name] }),
      "0 seconds",
    );
    expect(successOf(completed.exit)[0]?.state).toBe("completed");
  },
);

test("a completion job settles from the shared per-tick observation", async () => {
  const dependent = ServiceName.make("dependent");
  const plannedApp = {
    ...plan,
    services: {
      [web.name]: web,
      [dependent]: {
        ...web,
        name: dependent,
        dependsOn: [
          {
            service: web.name,
            condition: "service_completed_successfully" as const,
            required: true,
          },
        ],
      },
    },
  };
  const observations: Array<{ readonly time: number; readonly service: string }> = [];
  const provider = {
    ...TestRuntimeProvider,
    inspect: (target: Parameters<typeof TestRuntimeProvider.inspect>[0]) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        observations.push({ time: now, service: String(target.service) });
        const base = {
          app: plan.id,
          service: target.service,
          providerId: plan.provider,
          publications: { status: "unknown" as const },
          containerId: `${String(target.service)}-container`,
          lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(-10_000)),
        };
        return target.service === web.name && now >= 500
          ? { ...base, status: "exited" as const, exitCode: 0 }
          : { ...base, status: "running" as const };
      }),
  } satisfies Parameters<typeof waitForServiceReadiness>[0]["provider"];
  const timed = await runExitUnderClock(
    waitForServiceReadiness({ provider, plan: plannedApp, services: [web.name] }),
    "500 millis",
  );
  expect(successOf(timed.exit).map((row) => row.state)).toEqual(["completed"]);
  expect(
    observations.filter(
      (observation) => observation.service === String(web.name) && observation.time === 250,
    ),
  ).toHaveLength(1);
  // The exit tick observes the job once and the whole-barrier final check inspects once more.
  expect(
    observations.filter(
      (observation) => observation.service === String(web.name) && observation.time === 500,
    ),
  ).toHaveLength(2);
});

test("a completion job that outlasts the wait is not described as stopped", async () => {
  const dependent = ServiceName.make("dependent");
  const plannedApp = {
    ...plan,
    services: {
      [web.name]: web,
      [dependent]: {
        ...web,
        name: dependent,
        dependsOn: [
          { service: web.name, condition: "service_completed_successfully" as const, required: true },
        ],
      },
    },
  };
  const provider = {
    ...TestRuntimeProvider,
    inspect: () =>
      Effect.succeed({
        app: plan.id,
        service: web.name,
        providerId: plan.provider,
        publications: { status: "unknown" as const },
        containerId: "job",
        status: "running" as const,
      }),
  };
  const timed = await runExitUnderClock(
    waitForServiceReadiness({ provider, plan: plannedApp, services: [web.name] }),
    "2 minutes",
  );
  expect(failureOf(timed.exit)).toMatchObject({
    reason: "not-running",
    state: "running",
    message: "Service web is still running, but Lando expected its command to finish.",
  });
});

test("a three-service app inspects each service once per readiness tick", async () => {
  const job = ServiceName.make("job");
  const api = ServiceName.make("api");
  const consumer = ServiceName.make("consumer");
  const plannedApp = {
    ...plan,
    services: {
      [job]: { ...web, name: job },
      [api]: { ...web, name: api },
      [consumer]: {
        ...web,
        name: consumer,
        dependsOn: [{ service: job, condition: "service_completed_successfully" as const, required: true }],
      },
    },
  };
  const counts = new Map<string, number>();
  const provider = {
    ...TestRuntimeProvider,
    inspect: (target: Parameters<typeof TestRuntimeProvider.inspect>[0]) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const key = `${now}:${String(target.service)}`;
        counts.set(key, (counts.get(key) ?? 0) + 1);
        if (target.service === job && now >= 1_000) {
          return {
            app: plan.id,
            service: target.service,
            providerId: plan.provider,
            publications: { status: "unknown" as const },
            containerId: `${String(target.service)}-container`,
            lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(-10_000)),
            status: "exited" as const,
            exitCode: 0,
          };
        }
        return {
          app: plan.id,
          service: target.service,
          providerId: plan.provider,
          publications: { status: "unknown" as const },
          containerId: `${String(target.service)}-container`,
          lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(-10_000)),
          status: "running" as const,
        };
      }),
  } satisfies Parameters<typeof waitForServiceReadiness>[0]["provider"];
  const timed = await runExitUnderClock(
    waitForServiceReadiness({ provider, plan: plannedApp, services: [job, api] }),
    "1 second",
  );
  const states = Object.fromEntries(successOf(timed.exit).map((row) => [row.name, row.state]));
  expect(states).toMatchObject({ [String(job)]: "completed", [String(api)]: "running" });
  for (const time of [250, 500, 750]) {
    for (const service of [job, api]) {
      expect(counts.get(`${time}:${String(service)}`)).toBe(1);
    }
  }
  // On the exit tick each service sees the shared observation plus the whole-barrier final check.
  for (const service of [job, api]) {
    expect(counts.get(`1000:${String(service)}`)).toBe(2);
  }
});
