import { expect, test } from "bun:test";
import { AbsolutePath, ServiceName } from "@lando/sdk/schema";
import { Effect } from "effect";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { applied, container, desired, leftoverHarness } from "./leftover-support.ts";

test.each([
  { operation: "restart", relaunch: restartApp },
  { operation: "rebuild", relaunch: rebuildApp },
])("$operation --service stops a running leftover before starting it again", async ({ relaunch }) => {
  const calls: string[] = [];
  const harness = leftoverHarness(
    [
      container("web", { status: "running" }),
      container("worker", { status: "running" }),
      container("worker", {
        status: "running",
        containerId: "cid-other",
        appRoot: AbsolutePath.make(`${applied.root}-other`),
      }),
      container("worker", {
        status: "running",
        containerId: "cid-other-lando",
        dataRoot: "/lando-data/theirs",
      }),
    ],
    {
      onStop: ({ containerId }) => {
        calls.push(`stop ${containerId}`);
      },
      onApply: (plan) => {
        calls.push(`apply ${Object.keys(plan.services).join(",")}`);
      },
    },
  );

  const result = await Effect.runPromise(
    relaunch(
      { services: [ServiceName.make("worker")] },
      { plan: desired, root: desired.root, app: { kind: "user", id: desired.id, root: desired.root } },
    ).pipe(Effect.provide(harness.layer)),
  );

  expect(calls).toEqual(["stop cid-worker", "apply worker"]);
  expect(result.servicesStarted.map(({ name }) => String(name))).toEqual(["worker"]);
});
