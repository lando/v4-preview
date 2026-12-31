import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AbsolutePath,
  type AppliedAppPlan,
  ServiceName,
  appIdentityKey,
  appliedPlanRecord,
  landoCacheStoreName,
} from "@lando/sdk/schema";
import { makeAppliedAppPlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { destroyAppForTarget } from "../../src/operations/destroy.ts";
import { haltAppRuntime, stopAppForTarget } from "../../src/operations/stop.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";
import { makeHarness, plan } from "./start-progress-topology-support.ts";

test.each(["stop", "destroy"] as const)("%s leaves runtime readiness untouched", async (operation) => {
  let preparations = 0;
  const mutations: string[] = [];
  const harness = makeHarness({
    providerOverrides: {
      ensureReady: Effect.sync(() => {
        preparations += 1;
      }),
    },
    onStop: () => mutations.push("stop"),
    onDestroy: () => mutations.push("destroy"),
  });
  const target = { plan, root: plan.root, app: { kind: "user" as const, id: plan.id, root: plan.root } };

  if (operation === "stop") {
    await Effect.runPromise(haltAppRuntime(target).pipe(Effect.provide(harness.layer)));
  } else {
    await Effect.runPromise(destroyAppForTarget({}, target).pipe(Effect.provide(harness.layer)));
  }

  expect(preparations).toBe(0);
  expect(mutations).toEqual(["destroy"]);
});

test.each(["stop", "destroy"] as const)("%s handles an idle owning runtime", async (operation) => {
  let preparations = 0;
  let running = false;
  const mutations: string[] = [];
  const harness = makeHarness({
    appliedPlans: [plan],
    providerOverrides: {
      getStatus: Effect.sync(() => ({ state: running ? ("running" as const) : ("idle" as const) })),
      ensureReady: Effect.sync(() => {
        preparations += 1;
        running = true;
      }),
    },
    onDestroy: () => {
      if (!running) throw new Error("destroy reached an idle runtime");
      mutations.push("destroy");
    },
  });
  const target = { plan, root: plan.root, app: { kind: "user" as const, id: plan.id, root: plan.root } };
  const result =
    operation === "stop"
      ? (await Effect.runPromise(haltAppRuntime(target).pipe(Effect.provide(harness.layer)))).result
      : await Effect.runPromise(destroyAppForTarget({}, target).pipe(Effect.provide(harness.layer)));
  expect(result.outcome).toBe(operation === "stop" ? "unchanged" : "destroyed");
  expect(preparations).toBe(operation === "stop" ? 0 : 1);
  expect(mutations).toEqual(operation === "stop" ? [] : ["destroy"]);
});

test("idle stop uses the same status observation for coordination and provider action", async () => {
  let reads = 0;
  const mutations: string[] = [];
  const harness = makeHarness({
    appliedPlans: [plan],
    providerOverrides: {
      getStatus: Effect.sync(() => ({ state: ++reads === 1 ? ("idle" as const) : ("running" as const) })),
    },
    onDestroy: () => mutations.push("destroy"),
  });
  const target = { plan, root: plan.root, app: { kind: "user" as const, id: plan.id, root: plan.root } };
  await Effect.runPromise(haltAppRuntime(target).pipe(Effect.provide(harness.layer)));
  expect(mutations).toEqual([]);
  expect(reads).toBe(1);
});

test.each([
  { scope: "whole app", state: "idle" },
  { scope: "selected service", state: "idle" },
  { scope: "whole app", state: "running" },
  { scope: "selected service", state: "running" },
] as const)(
  "stop without a fresh Podman storage marker on a $state owning runtime ($scope)",
  async ({ scope, state }) => {
    const engineIdentity = {
      endpoint: "/run/podman.sock",
      fingerprint: `podman-storage-v1:${"a".repeat(64)}`,
    };
    const applied = appliedPlanRecord({ ...plan, engineIdentity });
    let reads = 0;
    let markerReads = 0;
    let routesWithdrawn = 0;
    const harness = makeHarness({
      appliedPlans: [applied],
      providerOverrides: {
        engineIdentity,
        readEngineIdentity: Effect.sync(() => {
          markerReads += 1;
          return undefined;
        }),
        getStatus: Effect.sync(() => ({ state: ++reads === 1 ? state : ("running" as const) })),
        ensureReady: Effect.die("stop must not launch the runtime"),
        list: () => Effect.die("idle stop must not list containers"),
        inspectAppliedFileSync: () => Effect.die("idle stop must not inspect native file-sync volumes"),
        bringDown: () => Effect.die("idle stop must not bring down containers"),
        bringDownObserved: () => Effect.die("idle stop must not stop observed containers"),
      },
      locateVolume: () => Effect.die("idle stop must not look up native volumes"),
      onRemoveRoutes: () => {
        routesWithdrawn += 1;
      },
    });
    const target = {
      phase: "applied" as const,
      plan: applied,
      root: applied.root,
      app: { kind: "user" as const, id: applied.id, root: applied.root },
    };
    const options = scope === "selected service" ? { services: [ServiceName.make("web")] } : {};

    const result = await Effect.runPromise(
      stopAppForTarget(options, target).pipe(Effect.provide(harness.layer), Effect.result),
    );

    expect(result).toMatchObject(
      state === "idle"
        ? { _tag: "Success", success: { outcome: "unchanged", servicesStopped: [], runtimeState: "idle" } }
        : { _tag: "Failure", failure: { _tag: "AppPlacementError" } },
    );
    expect(routesWithdrawn).toBe(state === "idle" && scope === "whole app" ? 1 : 0);
    expect(reads).toBe(1);
    expect(markerReads).toBe(state === "idle" ? 0 : 1);
  },
);

test("halt does not look up a retained global cache", async () => {
  const cache = landoCacheStoreName("composer");
  const recordedBase = appliedPlanRecord(plan);
  const applied: AppliedAppPlan = makeAppliedAppPlanFixture({
    ...recordedBase,
    stores: [...plan.stores, { name: cache, scope: "global", kind: "cache" }],
    primaryService: plan.primaryService,
  });
  const located: string[] = [];
  const harness = makeHarness({
    plannedApp: { ...applied, events: {} },
    appliedPlans: [applied],
    providerOverrides: {
      locateVolume: ({ store }) =>
        Effect.sync(() => {
          located.push(store);
          return { nativeName: store, coordinationKey: JSON.stringify(["endpoint:test", store]) };
        }),
    },
  });
  const target = {
    phase: "applied" as const,
    plan: applied,
    root: applied.root,
    app: { kind: "user" as const, id: applied.id, root: applied.root },
  };
  const result = await Effect.runPromise(haltAppRuntime(target).pipe(Effect.provide(harness.layer)));
  expect(result.result.outcome).toBe("stopped");
  expect(located).not.toContain(cache);
});

test("halt asks for this app's exact applied plan", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "lando-halt-exact-")));
  try {
    const root = AbsolutePath.make(base);
    const desired = { ...plan, root, identity: { appRoot: root, ownerKey: appIdentityKey("owner", root) } };
    const lookups: Array<string | undefined> = [];
    const harness = makeHarness({
      plannedApp: desired,
      resolveAppliedPlan: (_root, _app, lookup) => {
        lookups.push(lookup);
        return Effect.succeed(desired);
      },
    });
    const target = {
      plan: desired,
      root,
      app: { kind: "user" as const, id: desired.id, root },
      landofile: literalTestLandofile({ name: desired.name, services: {} }, root),
    };

    await Effect.runPromise(haltAppRuntime(target).pipe(Effect.provide(harness.layer)));

    expect(lookups.at(-1)).toBe("exact");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
