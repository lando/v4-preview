import { expect, test } from "bun:test";
import { AppId } from "@lando/sdk/schema";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Result } from "effect";
import { TestClock } from "effect/testing";
import { makeProviderDataPlane } from "../src/data-plane.ts";
import { dockerLifecycleDialect } from "../src/dialect.ts";
import { ephemeralDataHelperLabels } from "../src/ephemeral-data-helpers.ts";
import type { HelperOwnerIdentity } from "../src/helper-owner.ts";
import { VOLUME_INSTANCE_LABEL } from "../src/labels.ts";
import { bringDown } from "../src/podman/bring-down.ts";
import { volumeCreationLabels } from "../src/volume-creation.ts";
import { networkPlan } from "./authored-network-fixture.ts";
import {
  NOW,
  freshTime,
  generation,
  helperEngine,
  helperLabels,
  redactor,
  staleHelper,
} from "./support/stale-helper-engine.ts";

const SELF: HelperOwnerIdentity = {
  machine: "a".repeat(32),
  pidDomain: "pid:[4026531836]",
  pid: 100,
  boot: "boot-1",
  start: "500",
};

const OWNER: HelperOwnerIdentity = { ...SELF, pid: 200, start: "700" };

const ownerLabels = (owner: HelperOwnerIdentity) => ephemeralDataHelperLabels({ providerId: "test", owner });

const deadOwnerReclaim = {
  identity: Effect.succeed(SELF),
  probe: () => Effect.succeed({ state: "absent" as const }),
};

test("volume holder inventory includes stopped and running containers without ownership labels", async () => {
  const engine = helperEngine([
    { ...staleHelper("stopped"), labels: {} },
    { ...staleHelper("running"), state: "running", labels: {} },
  ]);
  const plane = makeProviderDataPlane({
    providerId: "test",
    capabilities: { volumeSnapshot: "none" },
    redactor,
    api: engine.api,
  });
  const app = AppId.make("app");

  expect(await Effect.runPromise(plane.volumeHolders({ app, store: "data" }))).toEqual([
    { id: "stopped", name: "stopped" },
    { id: "running", name: "running" },
  ]);
  expect(await Effect.runPromise(plane.volumeHolders({ app, store: "other" }))).toEqual([]);
});

test.each([
  { status: 500, body: "unavailable" },
  { status: 200, body: "invalid JSON" },
  { status: 200, body: JSON.stringify([{ Id: "suspect", Names: ["/suspect"] }]) },
  {
    status: 200,
    body: JSON.stringify([{ Id: "suspect", Names: ["/suspect"], Mounts: [{ Type: "volume" }] }]),
  },
  {
    status: 200,
    body: JSON.stringify([{ Id: "suspect", Names: ["/suspect"], Mounts: [{ Type: "unknown" }] }]),
  },
])("volume holder inventory fails instead of reporting no holders: %j", async (response) => {
  const plane = makeProviderDataPlane({
    providerId: "test",
    capabilities: { volumeSnapshot: "none" },
    redactor,
    api: { request: () => Effect.succeed(response) },
  });

  const error = await Effect.runPromise(
    Effect.flip(plane.volumeHolders({ app: AppId.make("app"), store: "data" })),
  );
  expect(error).toMatchObject({ _tag: "VolumeOperationError", operation: "volumeHolders", store: "data" });
});

test("only an explicit cleanup lookup reclaims a stale helper and returns fresh holder evidence", async () => {
  const engine = helperEngine([staleHelper("stale"), { ...staleHelper("foreign"), labels: {} }]);
  const plane = makeProviderDataPlane({
    providerId: "test",
    capabilities: { volumeSnapshot: "none" },
    redactor,
    api: engine.api,
  });
  const ref = { app: AppId.make("app"), store: "data" };

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      expect(yield* plane.volumeHolders(ref)).toEqual([
        { id: "stale", name: "stale", helper: true },
        { id: "foreign", name: "foreign" },
      ]);
      expect(yield* plane.volumeHolders(ref, { reclaimStaleHelpers: true })).toEqual([
        { id: "foreign", name: "foreign" },
      ]);
    }).pipe(Effect.provide(TestClock.layer())),
  );
  expect([...engine.volumes.keys()]).toEqual(["data"]);
});

test("a server error mentioning 'in use' does not establish that deletion was refused", async () => {
  const engine = helperEngine([]);
  const plane = makeProviderDataPlane({
    providerId: "test",
    capabilities: { volumeSnapshot: "none" },
    redactor,
    api: {
      request: (input) =>
        input.method === "DELETE"
          ? Effect.succeed({ status: 500, body: "volume is in use" })
          : engine.api.request(input),
    },
  });
  const failure = await Effect.runPromise(
    Effect.flip(plane.removeVolume({ app: AppId.make("app"), store: "data" }, generation)),
  );
  expect(failure).toMatchObject({
    _tag: "VolumeOperationError",
    operation: "removeVolume",
    details: { status: 500 },
  });
  expect(failure).not.toHaveProperty("inUseBy");
});

test("volume removal reclaims stale holders and retries once", async () => {
  const engine = helperEngine([staleHelper("first"), staleHelper("second")]);
  const plane = makeProviderDataPlane({
    providerId: "test",
    capabilities: { volumeSnapshot: "none" },
    redactor,
    api: engine.api,
  });
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      yield* plane.removeVolume({ app: AppId.make("app"), store: "data" }, generation);
    }).pipe(Effect.provide(TestClock.layer())),
  );
  expect([...engine.containers.keys()]).toEqual([]);
  expect([...engine.volumes.keys()]).toEqual([]);
  expect(
    engine.calls.filter((call) => call.method === "DELETE" && call.path === "/volumes/data"),
  ).toHaveLength(2);
});

test("volume removal refuses the retry when the volume was replaced after reclamation", async () => {
  const engine = helperEngine([staleHelper("stale")]);
  const replaced = "00000000-0000-4000-8000-000000000002";
  const plane = makeProviderDataPlane({
    providerId: "test",
    capabilities: { volumeSnapshot: "none" },
    redactor,
    api: {
      ...engine.api,
      request: (input) =>
        engine.api.request(input).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (input.method !== "DELETE" || input.path !== "/volumes/data") return;
              // Another process recreated the volume between the reclamation and the retry.
              engine.volumes.set("data", { Name: "data", Labels: { [VOLUME_INSTANCE_LABEL]: replaced } });
            }),
          ),
        ),
    },
  });
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      return yield* plane
        .removeVolume({ app: AppId.make("app"), store: "data" }, generation)
        .pipe(Effect.result);
    }).pipe(Effect.provide(TestClock.layer())),
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "VolumeOperationError", operation: "removeVolume" },
  });
  expect(engine.volumes.get("data")?.Labels?.[VOLUME_INSTANCE_LABEL]).toBe(replaced);
  expect(
    engine.calls.filter((call) => call.method === "DELETE" && call.path === "/volumes/data"),
  ).toHaveLength(1);
});

test("volume removal retries when another process already removed a stale holder", async () => {
  const engine = helperEngine([staleHelper("stale"), staleHelper("vanished")]);
  const plane = makeProviderDataPlane({
    providerId: "test",
    capabilities: { volumeSnapshot: "none" },
    redactor,
    api: {
      ...engine.api,
      request: (input) => {
        // The holder listing still names it, but it is gone by the time Lando inspects it.
        if (input.method === "GET" && input.path === "/containers/vanished/json")
          engine.containers.delete("vanished");
        return engine.api.request(input);
      },
    },
  });
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      yield* plane.removeVolume({ app: AppId.make("app"), store: "data" }, generation);
    }).pipe(Effect.provide(TestClock.layer())),
  );
  expect([...engine.containers.keys()]).toEqual([]);
  expect([...engine.volumes.keys()]).toEqual([]);
});

test.each([
  { ...staleHelper("remaining"), finishedAt: freshTime },
  { ...staleHelper("remaining"), state: "running" },
  { ...staleHelper("remaining"), labels: helperLabels("other") },
  { ...staleHelper("remaining"), labels: {} },
])("volume removal preserves all holders when one does not qualify: %j", async (remaining) => {
  const engine = helperEngine([staleHelper("stale"), remaining]);
  const plane = makeProviderDataPlane({
    providerId: "test",
    capabilities: { volumeSnapshot: "none" },
    redactor,
    api: engine.api,
  });
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      return yield* plane
        .removeVolume({ app: AppId.make("app"), store: "data" }, generation)
        .pipe(Effect.result);
    }).pipe(Effect.provide(TestClock.layer())),
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "VolumeOperationError", operation: "removeVolume", inUseBy: ["stale", "remaining"] },
  });
  if (!Result.isFailure(result)) return;
  expect(result.failure.message).toContain("remaining (remaining)");
  expect([...engine.containers.keys()]).toEqual(["stale", "remaining"]);
  expect([...engine.volumes.keys()]).toEqual(["data"]);
  expect(engine.calls.filter((call) => call.method === "DELETE")).toHaveLength(1);
});

test("volume removal does not retry endlessly when the engine still reports in-use", async () => {
  const engine = helperEngine([staleHelper("stale")]);
  const plane = makeProviderDataPlane({
    providerId: "test",
    capabilities: { volumeSnapshot: "none" },
    redactor,
    api: {
      request: (input) => {
        if (input.method === "DELETE" && input.path === "/volumes/data") {
          return Effect.sync(() => {
            engine.calls.push(input);
            return { status: 409, body: "volume is in use" };
          });
        }
        return engine.api.request(input);
      },
    },
  });
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      return yield* plane
        .removeVolume({ app: AppId.make("app"), store: "data" }, generation)
        .pipe(Effect.result);
    }).pipe(Effect.provide(TestClock.layer())),
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "VolumeOperationError", operation: "removeVolume" },
  });
  expect([...engine.containers.keys()]).toEqual([]);
  expect([...engine.volumes.keys()]).toEqual(["data"]);
  expect(
    engine.calls.filter((call) => call.method === "DELETE" && call.path === "/volumes/data"),
  ).toHaveLength(2);
});

test("bringDown reclaims stale holders before retrying its selected volume", async () => {
  const store = { name: "data", scope: "app", kind: "data" } as const;
  const plan = makeAppPlanFixture({
    ...networkPlan,
    services: {},
    stores: [store],
    primaryService: networkPlan.primaryService,
  });
  const engine = helperEngine([staleHelper("stale")]);
  engine.volumes.set(store.name, { Name: store.name, Labels: volumeCreationLabels(plan, store) });
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      return yield* bringDown(plan, {
        endpointNamespace: "test-daemon",
        api: {
          request: (input) => {
            if (input.path.startsWith("/networks/")) return Effect.succeed({ status: 404, body: "" });
            if (
              input.path.startsWith("/containers/json?") &&
              !decodeURIComponent(input.path).includes('"volume"')
            ) {
              return Effect.succeed({ status: 200, body: "[]" });
            }
            // This scenario injects no engine failures, so any failure here is a broken fixture.
            return engine.api.request(input).pipe(Effect.orDie);
          },
        },
        ctx: { providerId: "test", remediation: "Retry.", env: {}, redactor },
        dialect: dockerLifecycleDialect,
        volumes: true,
      });
    }).pipe(Effect.provide(TestClock.layer()), Effect.provide(makeTestStateStore().layer)),
  );
  expect(result.changed).toBe(true);
  expect([...engine.containers.keys()]).toEqual([]);
  expect([...engine.volumes.keys()]).toEqual([]);
  expect(
    engine.calls.filter((call) => call.method === "DELETE" && call.path === "/volumes/data"),
  ).toHaveLength(2);
});

test("bringDown retires a selected volume already gone once its stale holders are removed", async () => {
  const store = { name: "data", scope: "app", kind: "data" } as const;
  const plan = makeAppPlanFixture({
    ...networkPlan,
    services: {},
    stores: [store],
    primaryService: networkPlan.primaryService,
  });
  const engine = helperEngine([staleHelper("stale")]);
  engine.volumes.set(store.name, { Name: store.name, Labels: volumeCreationLabels(plan, store) });
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      return yield* bringDown(plan, {
        endpointNamespace: "test-daemon",
        api: {
          request: (input) => {
            if (input.path.startsWith("/networks/")) return Effect.succeed({ status: 404, body: "" });
            if (
              input.path.startsWith("/containers/json?") &&
              !decodeURIComponent(input.path).includes('"volume"')
            ) {
              return Effect.succeed({ status: 200, body: "[]" });
            }
            return engine.api.request(input).pipe(
              Effect.tap(() =>
                input.method === "DELETE" && input.path.startsWith("/containers/")
                  ? Effect.sync(() => {
                      engine.volumes.delete(store.name);
                    })
                  : Effect.void,
              ),
              Effect.orDie,
            );
          },
        },
        ctx: { providerId: "test", remediation: "Retry.", env: {}, redactor },
        dialect: dockerLifecycleDialect,
        volumes: true,
      });
    }).pipe(Effect.provide(TestClock.layer()), Effect.provide(makeTestStateStore().layer)),
  );
  expect(result.volumesRemoved.data).toBe(0);
  expect(result.skipped ?? []).toEqual([]);
  expect([...engine.containers.keys()]).toEqual([]);
  expect([...engine.volumes.keys()]).toEqual([]);
  expect(
    engine.calls.filter((call) => call.method === "DELETE" && call.path === "/volumes/data"),
  ).toHaveLength(1);
});

test("volume removal reclaims a dead owner's running helper and retries once", async () => {
  const engine = helperEngine([
    { id: "dead-owner", state: "running", running: true, labels: ownerLabels(OWNER) },
  ]);
  const plane = makeProviderDataPlane({
    providerId: "test",
    capabilities: { volumeSnapshot: "none" },
    redactor,
    api: engine.api,
    helperReclaim: deadOwnerReclaim,
  });
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      yield* plane.removeVolume({ app: AppId.make("app"), store: "data" }, generation);
    }).pipe(Effect.provide(TestClock.layer())),
  );
  expect([...engine.containers.keys()]).toEqual([]);
  expect([...engine.volumes.keys()]).toEqual([]);
  expect(
    engine.calls.filter((call) => call.method === "DELETE" && call.path === "/volumes/data"),
  ).toHaveLength(2);
});

test("bringDown reclaims a dead owner's running holder before retrying", async () => {
  const store = { name: "data", scope: "app", kind: "data" } as const;
  const plan = makeAppPlanFixture({
    ...networkPlan,
    services: {},
    stores: [store],
    primaryService: networkPlan.primaryService,
  });
  const engine = helperEngine([
    { id: "dead-owner", state: "running", running: true, labels: ownerLabels(OWNER) },
  ]);
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      engine.volumes.set(store.name, { Name: store.name, Labels: volumeCreationLabels(plan, store) });
      return yield* bringDown(plan, {
        endpointNamespace: "test-daemon",
        helperReclaim: deadOwnerReclaim,
        api: {
          request: (input) => {
            if (input.path.startsWith("/networks/")) return Effect.succeed({ status: 404, body: "" });
            if (
              input.path.startsWith("/containers/json?") &&
              !decodeURIComponent(input.path).includes('"volume"')
            ) {
              return Effect.succeed({ status: 200, body: "[]" });
            }
            // This scenario injects no engine failures, so any failure here is a broken fixture.
            return engine.api.request(input).pipe(Effect.orDie);
          },
        },
        ctx: { providerId: "test", remediation: "Retry.", env: {}, redactor },
        dialect: dockerLifecycleDialect,
        volumes: true,
      });
    }).pipe(Effect.provide(TestClock.layer()), Effect.provide(makeTestStateStore().layer)),
  );
  expect(result.changed).toBe(true);
  expect([...engine.containers.keys()]).toEqual([]);
  expect([...engine.volumes.keys()]).toEqual([]);
  expect(
    engine.calls.filter((call) => call.method === "DELETE" && call.path === "/volumes/data"),
  ).toHaveLength(2);
});
