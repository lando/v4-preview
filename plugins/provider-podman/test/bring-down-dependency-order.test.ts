import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineHttpRequest } from "@lando/container-runtime/engine-api";
import { makePluginStateStore } from "@lando/engine/plugins/context-state";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import {
  AbsolutePath,
  AppId,
  type AppliedAppPlan,
  type DependencyPlan,
  ProviderId,
  ServiceName,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import { makeAppliedAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { persistAppliedPlan } from "../src/applied-state.ts";
import { ownerOnlyFileAccess } from "./private-file-access.ts";
import { makeRuntimeProvider, podmanMarkerResponseFor, seededPodmanEngine } from "./provider-fixture.ts";

const dependency = (name: string): DependencyPlan => ({
  service: ServiceName.make(name),
  condition: "service_started",
  required: true,
});

const service = (name: string, dependsOn: readonly DependencyPlan[] = []) =>
  makeServicePlanFixture({
    name: ServiceName.make(name),
    type: "generic",
    provider: ProviderId.make("podman"),
    artifact: { kind: "ref" as const, ref: "busybox:1.37" },
    dependsOn,
  });

const planOf = (services: ReadonlyArray<ReturnType<typeof service>>): AppliedAppPlan =>
  makeAppliedAppPlanFixture({
    id: AppId.make("order"),
    name: "Order",
    slug: "order",
    root: AbsolutePath.make("/order"),
    provider: ProviderId.make("podman"),
    services: Object.fromEntries(services.map((entry) => [entry.name, entry])),
  });

const state = () =>
  makePluginStateStore(
    makeTestStateStore().service,
    AbsolutePath.make(join(tmpdir(), `lando-provider-podman-order-${crypto.randomUUID()}`)),
    ownerOnlyFileAccess,
  );

const makeFake = (plan: AppliedAppPlan) => {
  const calls: EngineHttpRequest[] = [];
  const labels = (serviceName: string) => ({
    "dev.lando.app": plan.id,
    "dev.lando.app-root": plan.root,
    "dev.lando.service": serviceName,
  });
  return {
    calls,
    api: {
      info: Effect.succeed({ host: { arch: "x64" }, version: { Version: "6.0.0" } }),
      ping: Effect.void,
      request: (input: EngineHttpRequest) =>
        Effect.sync(() => {
          const marker = podmanMarkerResponseFor(input);
          if (marker !== undefined) return marker;
          calls.push(input);
          if (input.method === "GET" && input.path.startsWith("/containers/json?"))
            return { status: 200, body: "[]" };
          if (input.method === "GET" && input.path.startsWith("/networks/")) return { status: 404, body: "" };
          const match = /^\/containers\/lando-order--([^/]+)\/json$/u.exec(input.path);
          if (input.method === "GET" && match !== null) {
            const name = match[1] ?? "";
            return {
              status: 200,
              body: JSON.stringify({ Id: `id-${name}`, Config: { Labels: labels(name) } }),
            };
          }
          return { status: 204, body: "" };
        }),
    },
  };
};

const paths = (calls: ReadonlyArray<EngineHttpRequest>, method: EngineHttpRequest["method"]) =>
  calls.filter((call) => call.method === method).map((call) => call.path);

const persistRecordedPlan = (store: ReturnType<typeof state>, plan: AppliedAppPlan) =>
  seededPodmanEngine().pipe(
    Effect.flatMap((engineIdentity) =>
      persistAppliedPlan(store, appliedPlanRecord({ ...plan, engineIdentity })),
    ),
  );

test("stop orders a recorded dependency through the real provider", async () => {
  // Given a pass-through plan with no edge and a record whose web depends on db.
  const passed = planOf([service("db"), service("web")]);
  const recorded = planOf([service("db"), service("web", [dependency("db")])]);
  const appliedPlanState = state();
  await Effect.runPromise(persistRecordedPlan(appliedPlanState, recorded));
  const fake = makeFake(passed);
  const provider = await Effect.runPromise(
    makeRuntimeProvider({ platform: "linux", env: {}, appliedPlanState, podmanApi: fake.api }),
  );

  // When
  await Effect.runPromise(provider.bringDown({ app: recorded.id, plan: passed }, { containers: "stop" }));

  // Then web's operation completes before db's stop is requested.
  expect(paths(fake.calls, "POST")).toEqual(["/containers/id-web/stop", "/containers/id-db/stop"]);
});

test("remove keeps the recorded dependency order and deletes the dependent first", async () => {
  const passed = planOf([service("db"), service("web")]);
  const recorded = planOf([service("db"), service("web", [dependency("db")])]);
  const appliedPlanState = state();
  await Effect.runPromise(persistRecordedPlan(appliedPlanState, recorded));
  const fake = makeFake(passed);
  const provider = await Effect.runPromise(
    makeRuntimeProvider({ platform: "linux", env: {}, appliedPlanState, podmanApi: fake.api }),
  );

  await Effect.runPromise(
    provider.bringDown({ app: recorded.id, plan: passed }, { containers: "remove", volumes: false }),
  );

  const webDelete = fake.calls.findIndex(
    ({ method, path }) => method === "DELETE" && path.startsWith("/containers/id-web?"),
  );
  const dbStop = fake.calls.findIndex(
    ({ method, path }) => method === "POST" && path === "/containers/id-db/stop",
  );
  expect(webDelete).toBeGreaterThanOrEqual(0);
  expect(dbStop).toBeGreaterThan(webDelete);
});

test("a passed plan that reverses the edge still follows the record", async () => {
  const passed = planOf([service("db", [dependency("web")]), service("web")]);
  const recorded = planOf([service("db"), service("web", [dependency("db")])]);
  const appliedPlanState = state();
  await Effect.runPromise(persistRecordedPlan(appliedPlanState, recorded));
  const fake = makeFake(passed);
  const provider = await Effect.runPromise(
    makeRuntimeProvider({ platform: "linux", env: {}, appliedPlanState, podmanApi: fake.api }),
  );

  await Effect.runPromise(provider.bringDown({ app: recorded.id, plan: passed }, { containers: "stop" }));

  expect(paths(fake.calls, "POST")).toEqual(["/containers/id-web/stop", "/containers/id-db/stop"]);
});

test("the record never widens the planned pass to a service only it names", async () => {
  const passed = planOf([service("web")]);
  const recorded = planOf([service("web"), service("ghost", [dependency("web")])]);
  const appliedPlanState = state();
  await Effect.runPromise(persistRecordedPlan(appliedPlanState, recorded));
  const fake = makeFake(passed);
  const provider = await Effect.runPromise(
    makeRuntimeProvider({ platform: "linux", env: {}, appliedPlanState, podmanApi: fake.api }),
  );

  const outcome = await Effect.runPromise(
    provider.bringDown({ app: recorded.id, plan: passed }, { containers: "stop" }),
  );

  if (outcome.kind === "no-op") throw new Error("expected a stopped outcome");
  expect(outcome.containers.map((receipt) => String(receipt.service))).toEqual(["web"]);
  expect(fake.calls.some((call) => call.path.includes("ghost"))).toBe(false);
});
