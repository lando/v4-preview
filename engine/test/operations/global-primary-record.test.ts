import { expect, test } from "bun:test";
import { ServiceName } from "@lando/sdk/schema";
import { Effect } from "effect";
import { mergeGlobalRecordedPlan } from "../../src/operations/global-ensure.ts";
import { plan, web } from "./start-progress-topology-support.ts";

test("global apply slices carry the election but only record it once the service is present", async () => {
  const worker = { ...web, name: ServiceName.make("worker") };
  const next = { ...web, name: ServiceName.make("next") };
  const prior = { ...plan, services: { [web.name]: web }, primaryService: web.name };
  const workerGroup = { ...plan, services: { [worker.name]: worker }, primaryService: next.name };
  const nextGroup = { ...plan, services: { [next.name]: next }, primaryService: next.name };

  const first = await Effect.runPromise(mergeGlobalRecordedPlan(workerGroup, prior));
  const second = await Effect.runPromise(mergeGlobalRecordedPlan(nextGroup, first));

  expect(workerGroup.primaryService).toBe(next.name);
  expect(Object.keys(first.services).sort()).toEqual(["web", "worker"]);
  expect(first).not.toHaveProperty("primaryService");
  expect(second.primaryService).toBe(next.name);
});
