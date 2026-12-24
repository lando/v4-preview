import { expect, test } from "bun:test";
import { AbsolutePath, AppId } from "@lando/sdk/schema";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { selectHostShellWarnings } from "../../src/operations/host-shell-warnings.ts";
import { withProjectEvents } from "../../src/planner/effective-events.ts";
import { attachEffectiveTooling } from "../../src/planner/effective-tooling.ts";

test("warns about task hooks Bun Shell can't run, except those that never run", () => {
  // Given
  const hook = { cmd: "echo $?", service: ":host" };
  const task = { cmd: "true", service: "web" };
  const plan = attachEffectiveTooling(
    withProjectEvents(
      makeAppPlanFixture({ id: AppId.make("hooks"), root: AbsolutePath.make("/tmp/hooks"), services: {} }),
      { "pre-build": [{ ...hook, if: false }, { ...hook, for: [] }, hook], "pre-off": [hook] },
    ),
    { build: task, off: { ...task, disabled: true } },
  );
  // Then
  expect(selectHostShellWarnings(plan).map(({ context }) => context?.path)).toEqual([
    "events.pre-build[2].cmd",
  ]);
});
