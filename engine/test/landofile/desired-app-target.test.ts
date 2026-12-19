import { expect, test } from "bun:test";
import { NotImplementedError } from "@lando/sdk/errors";
import { AppPlanner, LandofileService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { makeExecutableAppPlanFixture, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Layer, Result } from "effect";
import { planExistingApp, resolveDesiredAppTarget } from "../../src/landofile/app-resolution.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";
import { plan as observedPlan } from "../subsystems/gpg-agent/fixture.ts";

const plan = makeExecutableAppPlanFixture({ ...observedPlan, primaryService: observedPlan.primaryService });
const landofile = literalTestLandofile({ name: "desired", services: {} });
const failure = new NotImplementedError({
  message: "planning failed",
  commandId: "test",
  remediation: "test",
});
const registry = Layer.succeed(
  RuntimeProviderRegistry,
  makeTestRuntimeProviderRegistry({
    list: Effect.succeed([plan.provider]),
    select: () => Effect.die("Provider selection is not part of planning"),
  }),
);

test.each([
  ["live", { capabilities: "live" }],
  ["available", {}],
] as const)("resolves a user target planned with %s capabilities", async (source, marked) => {
  // Given
  const calls: string[] = [];
  const layer = Layer.mergeAll(
    registry,
    Layer.succeed(LandofileService, {
      discover: Effect.sync(() => {
        calls.push("load");
        return landofile;
      }),
    }),
    Layer.succeed(AppPlanner, {
      plan: (input, options) =>
        Effect.sync(() => {
          expect(input).toBe(landofile);
          calls.push(`plan:${String(options?.capabilities)}`);
          return plan;
        }),
    }),
  );
  // When
  const target = await Effect.runPromise(
    resolveDesiredAppTarget(source, "create").pipe(Effect.provide(layer)),
  );
  // Then: only a live plan is marked as one activation can trust
  expect(target).toEqual({
    plan,
    root: plan.root,
    app: { kind: "user", id: plan.id, root: plan.root },
    landofile,
    ...marked,
  });
  expect(calls).toEqual(["load", `plan:${source}`]);
});

test("preserves the planner failure when desired planning fails", async () => {
  // Given
  const layer = Layer.mergeAll(
    registry,
    Layer.succeed(LandofileService, { discover: Effect.succeed(landofile) }),
    Layer.succeed(AppPlanner, { plan: () => Effect.fail(failure) }),
  );
  // When
  const result = await Effect.runPromise(
    resolveDesiredAppTarget("live", "create").pipe(Effect.provide(layer), Effect.result),
  );
  // Then
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) expect(result.failure).toBe(failure);
});

test("returns only the plan and Landofile when planning without a target", async () => {
  // Given
  const planned: unknown[] = [];
  const layer = Layer.mergeAll(
    registry,
    Layer.succeed(LandofileService, { discover: Effect.succeed(landofile) }),
    Layer.succeed(AppPlanner, {
      plan: (_input, options) =>
        Effect.sync(() => {
          planned.push([options?.capabilities, options?.purpose]);
          return plan;
        }),
    }),
  );
  // When
  const result = await Effect.runPromise(planExistingApp.pipe(Effect.provide(layer)));
  // Then
  expect(result).toEqual({ plan, landofile });
  expect(planned).toEqual([["available", "existing"]]);
});
