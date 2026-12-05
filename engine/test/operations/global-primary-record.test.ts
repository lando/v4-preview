import { expect, test } from "bun:test";
import { ServiceName } from "@lando/sdk/schema";
import { Effect } from "effect";
import { advanceGlobalRecordedPlan } from "../../src/operations/global-recorded-plan.ts";
import { selectGlobalPlan } from "../../src/operations/global-selected-plan.ts";
import { plan, web } from "./start-progress-topology-support.ts";

test("global apply slices carry the election but only record it once the service is present", async () => {
  const worker = { ...web, name: ServiceName.make("worker") };
  const next = { ...web, name: ServiceName.make("next") };
  const prior = { ...plan, services: { [web.name]: web }, primaryService: web.name };
  const desired = { ...plan, services: { worker, next }, primaryService: next.name };
  const workerGroup = selectGlobalPlan(desired, new Set([worker.name]));

  const first = await Effect.runPromise(advanceGlobalRecordedPlan(prior, workerGroup, []));
  const second = await Effect.runPromise(
    advanceGlobalRecordedPlan(first, selectGlobalPlan(desired, new Set([next.name])), []),
  );

  expect(workerGroup.primaryService).toBe(next.name);
  expect(Object.keys(first.services).sort()).toEqual(["web", "worker"]);
  expect(first).not.toHaveProperty("primaryService");
  expect(second.primaryService).toBe(next.name);
});
