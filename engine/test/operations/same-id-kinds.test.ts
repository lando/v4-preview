import { expect, test } from "bun:test";
import { AppId, type AppPlan, type AppRef, SCRATCH_PLAN_EXTENSION_KEY, ServiceName } from "@lando/sdk/schema";
import { Effect } from "effect";
import { listLeftovers } from "../../src/operations/owned-containers.ts";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { stopAppForTarget } from "../../src/operations/stop.ts";
import { applied, container, desired, leftoverHarness } from "./leftover-support.ts";

const worker = ServiceName.make("worker");

// A scratch app that runs in the user app's folder can also carry its id.
const asScratch = (plan: AppPlan): AppPlan => ({
  ...plan,
  extensions: { ...plan.extensions, [SCRATCH_PLAN_EXTENSION_KEY]: { id: plan.id } },
});

const running = { status: "running" } as const;
const user = [
  container("web", { ...running, containerId: "user-web" }),
  container("worker", { ...running, containerId: "user-worker" }),
];
const scratch = [
  container("web", { ...running, scratch: true, containerId: "scratch-web" }),
  container("worker", { ...running, scratch: true, containerId: "scratch-worker" }),
];

const kinds = [
  { kind: "user" as const, record: applied, plan: desired, own: "user-worker" },
  { kind: "scratch" as const, record: asScratch(applied), plan: asScratch(desired), own: "scratch-worker" },
];

const harnessFor = ({ record, plan }: (typeof kinds)[number]) => {
  const stopped: Array<string | undefined> = [];
  const harness = leftoverHarness([...user, ...scratch], {
    record,
    plannedApp: plan,
    onStop: ({ containerId }) => stopped.push(containerId),
  });
  return { ...harness, stopped };
};

const targetFor = ({ kind, plan }: (typeof kinds)[number], selected = plan) => ({
  plan: selected,
  root: plan.root,
  app: { kind, id: AppId.make(plan.id), root: plan.root } satisfies AppRef,
});

test.each(kinds)("stopping a $kind app leaves the other app of its id and root running", async (app) => {
  const harness = harnessFor(app);

  await Effect.runPromise(
    stopAppForTarget({}, targetFor(app, app.record)).pipe(Effect.provide(harness.layer)),
  );

  // The planful stop takes `web`; this is every container stopped by its native id beside it.
  expect(harness.stopped).toEqual([app.own]);
});

test.each(kinds)("stop --service on a $kind app stops only its own container", async (app) => {
  const harness = harnessFor(app);

  const result = await Effect.runPromise(
    stopAppForTarget({ services: [worker] }, targetFor(app)).pipe(Effect.provide(harness.layer)),
  );

  expect(harness.stopped).toEqual([app.own]);
  expect(result.containers).toEqual([{ service: worker, containerId: app.own, action: "stopped" }]);
});

test.each(
  kinds.flatMap((app) => [
    { ...app, operation: "restart", relaunch: restartApp },
    { ...app, operation: "rebuild", relaunch: rebuildApp },
  ]),
)("$operation --service on a $kind app stops only its own container", async ({ relaunch, ...app }) => {
  const harness = harnessFor(app);

  await Effect.runPromise(
    relaunch({ services: [worker] }, targetFor(app)).pipe(Effect.provide(harness.layer)),
  );

  expect(harness.stopped).toEqual([app.own]);
});

test.each(kinds)("the leftovers of a $kind app are only its own containers", async (app) => {
  const harness = harnessFor(app);

  const leftovers = await Effect.runPromise(
    Effect.flatMap(harness.runtimeProviderRegistry.select(app.record), (provider) =>
      listLeftovers(app.record, provider),
    ),
  );

  expect(leftovers.map(({ containerId }) => containerId)).toEqual([app.own]);
});
