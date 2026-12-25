import { expect, test } from "bun:test";
import { planAppIdentity } from "@lando/sdk/schema";
import { AppPlanner } from "@lando/sdk/services";
import { Effect } from "effect";
import { startApp } from "../../src/operations/start.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { identityPlan, identityTarget } from "./data-identity-support.ts";
import { makeHarness } from "./start-progress-topology-support.ts";

const startRecording = async (marked: boolean) => {
  const planned = identityPlan("retained", "retained");
  const asked: unknown[] = [];
  const recording = AppPlanner.of({
    plan: (_landofile, options) =>
      Effect.sync(() => {
        asked.push(options?.capabilities);
        return {
          ...planned,
          valueModel: 1 as const,
          identity: { ...planAppIdentity(planned), dataName: options?.dataName ?? "retained" },
        };
      }),
  });
  const harness = makeHarness({ plannedApp: planned, stateStore: makeTestStateStore() });
  const target = { ...identityTarget(planned), ...(marked ? { capabilities: "live" as const } : {}) };
  await Effect.runPromise(
    startApp({}, target).pipe(Effect.provideService(AppPlanner, recording), Effect.provide(harness.layer)),
  );
  return asked;
};

test("activation replans a retained target against live capabilities from its own Landofile", async () => {
  // Given a target planned earlier with whatever its provider could answer, as a library handle keeps
  // When it starts
  const asked = await startRecording(false);
  // Then activation planned it again, live
  expect(asked).toEqual(["live"]);
});

test("activation keeps a target already planned live", async () => {
  // Given a target the start command just planned live
  // When it starts
  const asked = await startRecording(true);
  // Then activation does not plan it again
  expect(asked).toEqual([]);
});
