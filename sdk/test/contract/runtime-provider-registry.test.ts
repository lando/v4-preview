import { expect, expectTypeOf, test } from "bun:test";
import { AbsolutePath, AppId, ServiceName, appliedPlanRecord } from "@lando/sdk/schema";
import {
  TestRuntimeProvider,
  type TestRuntimeProviderRegistryOverrides,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { Effect } from "effect";
import { testProviderPlan } from "./test-provider-plan.ts";

test("a default test registry retains its own applied state without sharing it", async () => {
  const registryA = makeTestRuntimeProviderRegistry();
  const registryB = makeTestRuntimeProviderRegistry();
  const id = `registry-isolation-${crypto.randomUUID()}`;
  const plan = {
    ...testProviderPlan,
    id: AppId.make(id),
    slug: id,
    root: AbsolutePath.make(`/tmp/${id}`),
  };
  const target = { app: plan.id, kind: "user" as const };

  const observed = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const initial = yield* registryA.select(plan);
        yield* initial.apply(plan, { reconcile: true });
        const reselected = yield* registryA.select(plan);
        const other = yield* registryB.select(plan);
        return [
          (yield* reselected.list(target)).map(({ service, status }) => ({ service, status })),
          yield* other.list(target),
          yield* TestRuntimeProvider.list(target),
        ];
      }),
    ),
  );

  expect(observed).toEqual([[{ service: ServiceName.make("web"), status: "running" }], [], []]);
});

test("an evidence-only registry double answers resolveAppliedPlan from applied evidence", async () => {
  const registry = makeTestRuntimeProviderRegistry({
    resolveTeardownEvidence: () => Effect.succeed({ kind: "applied", plan: testProviderPlan }),
  });

  const plan = await Effect.runPromise(
    registry.resolveAppliedPlan(testProviderPlan.root, { kind: "user", id: testProviderPlan.id }),
  );

  expect(plan).toEqual(appliedPlanRecord(testProviderPlan));
});

test("an evidence-only registry double with orphan evidence answers no applied plan", async () => {
  const registry = makeTestRuntimeProviderRegistry({
    resolveTeardownEvidence: () => Effect.succeed({ kind: "orphans", groups: [] }),
  });

  expect(
    await Effect.runPromise(
      registry.resolveAppliedPlan(testProviderPlan.root, { kind: "user", id: testProviderPlan.id }),
    ),
  ).toBeUndefined();
});

test("both applied-state overrides answer their own divergence", async () => {
  const registry = makeTestRuntimeProviderRegistry({
    divergent: {
      resolveAppliedPlan: () => Effect.succeed(testProviderPlan),
      resolveTeardownEvidence: () => Effect.succeed({ kind: "orphans", groups: [] }),
    },
  });

  expect(
    await Effect.runPromise(
      registry.resolveAppliedPlan(testProviderPlan.root, { kind: "user", id: testProviderPlan.id }),
    ),
  ).toEqual(appliedPlanRecord(testProviderPlan));
  expect(
    await Effect.runPromise(
      registry.resolveTeardownEvidence(testProviderPlan.root, { kind: "user", id: testProviderPlan.id }),
    ),
  ).toEqual({ kind: "orphans", groups: [] });
});

test("registry fixtures select at most one source of applied state", () => {
  const resolveAppliedPlan = () => Effect.succeed(testProviderPlan);
  const appliedState = () => Effect.succeed({ kind: "absent" as const });
  const divergent = { resolveAppliedPlan, resolveTeardownEvidence: appliedState };
  expectTypeOf(divergent).not.toExtend<TestRuntimeProviderRegistryOverrides>();
  expectTypeOf({ appliedState, resolveAppliedPlan }).not.toExtend<TestRuntimeProviderRegistryOverrides>();
  expectTypeOf({
    appliedState,
    resolveTeardownEvidence: appliedState,
  }).not.toExtend<TestRuntimeProviderRegistryOverrides>();
  expectTypeOf({ appliedState, divergent }).not.toExtend<TestRuntimeProviderRegistryOverrides>();
  expectTypeOf({ divergent: { resolveAppliedPlan } }).not.toExtend<TestRuntimeProviderRegistryOverrides>();
});

test("both lookups use current evidence for the requested root and app", async () => {
  const { root, id } = testProviderPlan;
  const app = { kind: "user", id } as const;
  let present = true;
  const registry = makeTestRuntimeProviderRegistry({
    appliedState: (requestedRoot, requestedApp) =>
      Effect.sync(() => {
        expect(requestedRoot).toBe(root);
        expect(requestedApp).toEqual(app);
        return present
          ? { kind: "applied" as const, plan: testProviderPlan, ownership: [] }
          : { kind: "owned" as const, ownership: [] };
      }),
  });
  const plan = appliedPlanRecord(testProviderPlan);
  const read = () =>
    Effect.runPromise(
      Effect.all([registry.resolveAppliedPlan(root, app), registry.resolveTeardownEvidence(root, app)]),
    );
  expect(await read()).toEqual([plan, { kind: "applied", plan, ownership: [] }]);
  present = false;
  expect(await read()).toEqual([undefined, { kind: "owned", ownership: [] }]);
});

test("a plan override replaces both base lookups and teardown always asks for an exact match", async () => {
  const base = makeTestRuntimeProviderRegistry({
    appliedState: () => Effect.die("the inherited fixture must be replaced"),
  });
  const registry = makeTestRuntimeProviderRegistry({
    base,
    resolveAppliedPlan: (_root, _app, lookup) =>
      Effect.succeed(lookup === "exact" ? testProviderPlan : undefined),
  });
  const { root } = testProviderPlan;
  expect(await Effect.runPromise(registry.resolveAppliedPlan(root, undefined, "ancestor"))).toBeUndefined();
  expect(await Effect.runPromise(registry.resolveTeardownEvidence(root))).toEqual({
    kind: "applied",
    plan: appliedPlanRecord(testProviderPlan),
  });
});

test("an inventory override supplies strict reads ahead of the base unless explicitly overridden", async () => {
  const base = makeTestRuntimeProviderRegistry({
    readAppliedPlanStrict: () => Effect.die("the base must not read the old inventory"),
  });
  const fixture = {
    base,
    appliedStateInventory: () => Effect.succeed({ plans: [testProviderPlan], unreadable: [] }),
  };
  const registry = makeTestRuntimeProviderRegistry(fixture);
  expect(await Effect.runPromise(registry.readAppliedPlanStrict(testProviderPlan))).toEqual(
    appliedPlanRecord(testProviderPlan),
  );
  const explicit = makeTestRuntimeProviderRegistry({
    ...fixture,
    readAppliedPlanStrict: () => Effect.succeed(undefined),
  });
  expect(await Effect.runPromise(explicit.readAppliedPlanStrict(testProviderPlan))).toBeUndefined();
});
