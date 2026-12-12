import { describe, expect, test } from "bun:test";
import {
  type AppPlan,
  CLONED_SERVICE_PROVENANCE_KEY,
  type HealthcheckPlan,
  PortNumber,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { recordedStartCommand } from "../../src/operations/accelerated-start-record.ts";
import { parkServices, selectParkedStartPlan } from "../../src/operations/parked-start.ts";
import { appSteps } from "../../src/services/build-app-plan.ts";
import { plan, web } from "./start-progress-topology-support.ts";

const probe: HealthcheckPlan = {
  kind: "command",
  command: ["check"],
  retries: 1,
  timeoutSeconds: 1,
  intervalSeconds: 1,
};
const edge = (
  name: string,
  condition: ServicePlan["dependsOn"][number]["condition"] = "service_started",
) => ({
  service: ServiceName.make(name),
  condition,
  required: true,
});
const service = (
  name: string,
  extras: Pick<
    Partial<ServicePlan>,
    "dependsOn" | "healthcheck" | "readiness" | "readinessSource" | "provenance" | "extensions"
  > = {},
): ServicePlan => makeServicePlanFixture({ ...web, name: ServiceName.make(name), endpoints: [], ...extras });
const appStep = (id: string, dependsOn: ReadonlyArray<string> = []) => ({
  id,
  phase: "app",
  command: { command: ["true"] },
  ...(dependsOn.length === 0 ? {} : { dependsOn: [...dependsOn] }),
});
const withSteps = (steps: ReadonlyArray<ReturnType<typeof appStep>>): Pick<ServicePlan, "extensions"> => ({
  extensions: { "@lando/core/service-features": { buildSteps: steps } },
});
const database: ServicePlan = makeServicePlanFixture({
  name: ServiceName.make("db"),
  type: "postgres",
  provider: web.provider,
  metadata: web.metadata,
  connection: {
    family: "postgres",
    port: PortNumber.make(5432),
    creds: { user: "lando", database: "app", password: "fixture-password" },
  },
});
const appWith = (...services: ReadonlyArray<ServicePlan>): AppPlan =>
  makeAppPlanFixture({
    ...plan,
    services: Object.fromEntries(services.map((entry) => [entry.name, entry])),
    primaryService: plan.primaryService,
  });
const select = (app: AppPlan, ...names: ReadonlyArray<string>) =>
  Effect.runPromise(
    selectParkedStartPlan(
      app,
      names.map((name) => ServiceName.make(name)),
    ).pipe(Effect.result),
  );
const selected = async (app: AppPlan, ...names: ReadonlyArray<string>) => {
  const result = await select(app, ...names);
  if (result._tag === "Failure") throw new Error(`unexpected refusal: ${result.failure.message}`);
  return result.success;
};

describe("parkServices", () => {
  test("holds only the named services and drops their health, readiness, and healthy waits on each other", () => {
    const app = appWith(
      service("cache", { healthcheck: probe }),
      service("api", {
        healthcheck: probe,
        readiness: probe,
        readinessSource: "authored",
        dependsOn: [edge("cache", "service_healthy"), edge("web", "service_healthy")],
      }),
      service("web", { healthcheck: probe }),
    );
    const parked = parkServices(app, [ServiceName.make("api"), ServiceName.make("web")]);
    const api = parked.services[ServiceName.make("api")];
    expect(api?.parked).toBe(true);
    expect(api?.healthcheck).toBeUndefined();
    expect(api?.readiness).toBeUndefined();
    expect(api?.readinessSource).toBeUndefined();
    expect(api?.dependsOn).toEqual([edge("cache", "service_healthy"), edge("web", "service_started")]);
    expect(parked.services[ServiceName.make("cache")]).toEqual(app.services[ServiceName.make("cache")]);
    expect(parked.routes).toBe(app.routes);
    expect(parked.stores).toBe(app.stores);
  });

  test("a parked service has no app build steps until it is started normally", () => {
    const app = appWith(service("web", withSteps([appStep("install")])));
    expect(appSteps(app)).toHaveLength(1);
    expect(appSteps(parkServices(app, [ServiceName.make("web")]))).toEqual([]);
  });
});

describe("selectParkedStartPlan", () => {
  test("parks the requested service, starts its prerequisites normally, and leaves its companions out", async () => {
    const app = appWith(
      service("db"),
      service("web", { dependsOn: [edge("db")] }),
      service("web-scheduler", {
        dependsOn: [edge("web")],
        provenance: { [CLONED_SERVICE_PROVENANCE_KEY]: { feature: "schedule", from: "web" } },
      }),
    );
    const result = await selected(app, "web");
    expect(Object.keys(result.services)).toEqual(["db", "web"]);
    expect(result.services[ServiceName.make("web")]?.parked).toBe(true);
    expect(result.services[ServiceName.make("db")]?.parked).toBeUndefined();
  });

  test.each([
    {
      reason: "selection-required",
      app: appWith(service("web")),
      names: [],
    },
    {
      reason: "companion",
      app: appWith(
        service("web"),
        service("web-scheduler", {
          dependsOn: [edge("web")],
          provenance: { [CLONED_SERVICE_PROVENANCE_KEY]: { feature: "schedule", from: "web" } },
        }),
      ),
      names: ["web-scheduler"],
    },
    {
      reason: "completion-intent",
      app: appWith(
        service("prepare"),
        service("web", { dependsOn: [edge("prepare", "service_completed_successfully")] }),
      ),
      names: ["prepare"],
    },
    {
      reason: "database",
      app: appWith(database),
      names: ["db"],
    },
    {
      reason: "parked-dependency",
      app: appWith(
        service("a", { dependsOn: [edge("b")] }),
        service("b", { dependsOn: [edge("c")] }),
        service("c"),
      ),
      names: ["a", "c"],
    },
    {
      reason: "parked-build-step",
      app: appWith(
        service("web", withSteps([appStep("install")])),
        service("api", withSteps([appStep("migrate", ["web:app:install"])])),
        service("front", { dependsOn: [edge("api")] }),
      ),
      names: ["web", "front"],
    },
  ] as const)("refuses $reason before anything starts", async ({ reason, app, names }) => {
    const result = await select(app, ...names);
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ServiceParkError", reason } });
  });

  test("an unknown name stays a selection error", async () => {
    const result = await select(appWith(service("web")), "nope");
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ServiceNotFoundError" } });
  });
});

test("an unfinished parked start names the request that parks, not its expanded selection", () => {
  const record = {
    attemptId: "a",
    appId: "app",
    appRoot: "/app",
    providerId: "test",
    engineId: "mutagen",
    mountPlanDigest: "d",
    services: [ServiceName.make("db"), ServiceName.make("web")],
    parkedServices: [ServiceName.make("web")],
    phase: "preparing",
    targets: [],
    sessions: [],
  } as const;
  expect(recordedStartCommand(record)).toBe("lando start -s web --park");
  const { parkedServices: _, ...ordinary } = record;
  expect(recordedStartCommand(ordinary)).toBe("lando start -s db -s web");
});
