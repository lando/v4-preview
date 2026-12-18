import { expect, test } from "bun:test";
import { AbsolutePath, AppId, ServiceName, appliedPlanRecord } from "@lando/sdk/schema";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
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
  const target = { app: plan.id };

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
    resolveAppliedPlan: () => Effect.succeed(testProviderPlan),
    resolveTeardownEvidence: () => Effect.succeed({ kind: "orphans", groups: [] }),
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
