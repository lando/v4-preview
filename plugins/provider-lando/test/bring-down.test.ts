import { describe, expect, test } from "bun:test";
import type { EngineHttpRequest, PodmanApiClient } from "@lando/container-runtime/engine-api";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { bringDown as runtimeBringDown } from "@lando/provider-lando";
import { AppId, type AppPlan, ServiceName } from "@lando/sdk/schema";
import type { LandoEvent } from "@lando/sdk/services";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { bringUp } from "./provider-fixture.ts";
import { appRoot, makeFakeApi, plan, servicePlan, volumeSelector } from "./support/bring-down-fixture.ts";

const bringDown: typeof runtimeBringDown = (plan, options) =>
  runtimeBringDown(plan, { ...options, endpointNamespace: "test-daemon" }).pipe(
    Effect.provide(makeTestStateStore().layer),
  );

describe("provider-lando bringDown", () => {
  test("stops and removes every service, removes the app network, preserves volumes, and is idempotent", async () => {
    const fake = makeFakeApi();
    const events: LandoEvent[] = [];
    const eventService = {
      publish: (event: LandoEvent) => Effect.sync(() => events.push(event)).pipe(Effect.asVoid),
    };

    await Effect.runPromise(bringUp(plan, { api: fake.api }));
    const first = await Effect.runPromise(bringDown(plan, { api: fake.api, eventService }));
    const firstBatch = events.length;
    const second = await Effect.runPromise(bringDown(plan, { api: fake.api, eventService }));

    expect(first.changed).toBe(true);
    expect(second.changed).toBe(false);
    expect(fake.existing.size).toBe(0);
    expect(Array.from(fake.networks)).toEqual(["lando_bridge_network"]);
    expect(fake.volumes.has("bringdownapp_database_data")).toBe(true);
    expect(fake.volumes.has("lando-cache-npm")).toBe(true);
    expect(fake.calls.some((call) => call.method === "DELETE" && call.path.startsWith("/volumes/"))).toBe(
      false,
    );
    // Each service publishes one paired stop lifecycle per call; concurrent services may interleave.
    expect(events).toHaveLength(firstBatch * 2);
    for (const batch of [events.slice(0, firstBatch), events.slice(firstBatch)]) {
      expect(batch).toHaveLength(Object.keys(plan.services).length * 2);
      for (const service of Object.values(plan.services)) {
        expect(
          batch
            .filter((event) => "serviceName" in event && event.serviceName === service.name)
            .map((event) => event._tag),
        ).toEqual(["pre-service-stop", "post-service-stop"]);
      }
    }
  });

  test("bringing down an app that was never created is a no-op success, volumes included", async () => {
    // Live harnesses register teardown before bring-up, so this runs when
    // bring-up failed before creating anything.
    const fake = makeFakeApi();
    fake.volumes.clear();

    const result = await Effect.runPromise(bringDown(plan, { api: fake.api, volumes: true }));

    expect(result.changed).toBe(false);
    expect(result.volumesRemoved).toEqual({ data: 0, cache: 0 });
  });

  test("global stop failures suggest global cleanup without claiming app volume flags", async () => {
    const globalPlan: AppPlan = makeAppPlanFixture({
      ...plan,
      id: AppId.make("global"),
      slug: "global",
      services: { [ServiceName.make("node")]: servicePlan("node") },
      stores: [],
      primaryService: plan.primaryService,
    });
    const failedStopApi: PodmanApiClient = {
      info: Effect.succeed({}),
      ping: Effect.succeed(undefined),
      request: (request) =>
        Effect.sync(() => {
          if (request.method === "GET" && request.path.endsWith("/json")) {
            const global = request.path === "/containers/lando-global--node/json";
            return {
              status: 200,
              body: JSON.stringify({
                Id: global ? "global-node-id" : "app-node-id",
                Config: {
                  Labels: {
                    "dev.lando.app": global ? globalPlan.id : plan.id,
                    "dev.lando.app-root": appRoot,
                    "dev.lando.service": "node",
                  },
                },
              }),
            };
          }
          if (request.method === "POST" && request.path.endsWith("/stop")) {
            return { status: 500, body: "stop failed" };
          }
          if (request.method === "GET" && request.path.startsWith("/containers/json?")) {
            return { status: 200, body: "[]" };
          }
          return { status: 500, body: `unexpected ${request.method} ${request.path}` };
        }),
    };

    const globalError = await Effect.runPromise(
      bringDown(globalPlan, { api: failedStopApi }).pipe(Effect.flip),
    );
    expect(globalError._tag).toBe("ProviderUnavailableError");
    expect(globalError.remediation).toContain("run the same command again");
    expect(globalError.remediation).toContain("lando global:destroy");
    expect(globalError.remediation).toContain("--purge");
    expect(globalError.remediation).not.toContain("lando destroy");
    expect(globalError.remediation).not.toContain("--volumes");
    expect(globalError.remediation).not.toContain("lando global:stop");

    const appError = await Effect.runPromise(bringDown(plan, { api: failedStopApi }).pipe(Effect.flip));
    expect(appError.remediation).toContain("run the same command again");
    expect(appError.remediation).toContain("--volumes");
    expect(appError.remediation).not.toContain("lando destroy");
  });

  test("purgeCaches removes cache volumes without removing app data volumes", async () => {
    const fake = makeFakeApi();

    await Effect.runPromise(bringUp(plan, { api: fake.api }));
    await Effect.runPromise(bringDown(plan, { api: fake.api, volumes: false, purgeCaches: true }));

    expect(fake.volumes.has("bringdownapp_database_data")).toBe(true);
    expect(fake.volumes.has("lando-cache-npm")).toBe(false);
  });

  test("does not directly delete a planned volume owned by another app", async () => {
    const foreignPlan: AppPlan = makeAppPlanFixture({
      ...plan,
      services: {},
      stores: [{ name: "foreign-data", scope: "app", kind: "data" }],
      primaryService: plan.primaryService,
    });
    const calls: EngineHttpRequest[] = [];
    const api: PodmanApiClient = {
      info: Effect.succeed({}),
      ping: Effect.succeed(undefined),
      request: (request) =>
        Effect.sync(() => {
          calls.push(request);
          if (request.method === "GET" && request.path.startsWith("/networks/")) {
            return { status: 404, body: "" };
          }
          if (request.method === "GET" && request.path === "/volumes/foreign-data") {
            return {
              status: 200,
              body: JSON.stringify({
                Name: "foreign-data",
                Labels: { "dev.lando.volume-selector": volumeSelector("otherapp", "data") },
              }),
            };
          }
          if (request.method === "DELETE" && request.path === "/volumes/foreign-data") {
            return { status: 204, body: "" };
          }
          if (request.method === "GET" && request.path === "/volumes") {
            return {
              status: 200,
              body: JSON.stringify({
                Volumes: [
                  {
                    Name: "foreign-data",
                    Labels: { "dev.lando.volume-selector": volumeSelector("otherapp", "data") },
                  },
                ],
              }),
            };
          }
          if (request.method === "GET" && request.path.startsWith("/containers/json?")) {
            return { status: 200, body: "[]" };
          }
          return { status: 500, body: `unexpected ${request.method} ${request.path}` };
        }),
    };

    await Effect.runPromise(bringDown(foreignPlan, { api, volumes: true }));

    expect(calls).toContainEqual({ method: "GET", path: "/volumes" });
    expect(calls).not.toContainEqual({ method: "DELETE", path: "/volumes/foreign-data" });
  });

  test.each([false, true])(
    "volume cleanup preserves the cache unless purge is requested (%s)",
    async (purgeCaches) => {
      const fake = makeFakeApi();

      await Effect.runPromise(bringUp(plan, { api: fake.api }));
      const result = await Effect.runPromise(bringDown(plan, { api: fake.api, volumes: true, purgeCaches }));

      expect(result.volumesRemoved).toEqual({ data: 1, cache: purgeCaches ? 1 : 0 });
      expect([...fake.volumes]).toEqual(purgeCaches ? [] : ["lando-cache-npm"]);
      expect(fake.calls.some((call) => call.path.startsWith("/libpod/volumes/prune"))).toBe(false);
    },
  );

  test("default cleanup does not prune named volumes without explicit destructive intent", async () => {
    const fake = makeFakeApi();

    await Effect.runPromise(bringUp(plan, { api: fake.api }));
    await Effect.runPromise(bringDown(plan, { api: fake.api }));

    expect(fake.calls.some((call) => call.path.startsWith("/libpod/volumes/prune"))).toBe(false);
  });
});
