import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { AppId, appliedPlanRecord } from "@lando/sdk/schema";
import { FileSyncEngine } from "@lando/sdk/services";
import { TestFileSyncEngine } from "@lando/sdk/test";
import { Effect } from "effect";
import { appLockTarget, withAppMutationLock } from "../../src/operations/app-mutation-lock.ts";
import { retireSupersededRealizations } from "../../src/operations/superseded-realizations.ts";
import { selectPreparedProvider } from "../../src/providers/prepared.ts";
import { oldPlan, ordinaryPlan, rotationHarness } from "./start-file-sync-rotation-support.ts";

test.each([
  { failDrain: false, leavesContainer: false },
  { failDrain: false, leavesContainer: true },
  { failDrain: true, leavesContainer: false },
])(
  "rename uses the recorded sync engine and keeps what a retry needs (drain fails: $failDrain, container left: $leavesContainer)",
  async ({ failDrain, leavesContainer }) => {
    const desired = { ...ordinaryPlan, id: AppId.make("renamed"), name: "renamed", slug: "renamed" };
    const harness = await Effect.runPromise(
      rotationHarness({ desired, leavesContainer, ...(failDrain ? { failAt: "conflict" as const } : {}) }),
    );
    const superseded = harness.applied();
    try {
      const target = {
        plan: desired,
        root: desired.root,
        app: { kind: "user" as const, id: desired.id, root: desired.root },
      };
      const result = await Effect.runPromise(
        withAppMutationLock(
          appLockTarget(desired),
          Effect.gen(function* () {
            const provider = yield* selectPreparedProvider(desired);
            yield* retireSupersededRealizations(target, superseded === undefined ? [] : [superseded], {
              provider,
            });
          }),
        ).pipe(
          Effect.provideService(FileSyncEngine, {
            ...TestFileSyncEngine,
            id: "unrelated-desired-engine",
            listSessions: () => Effect.die("must use the recorded engine"),
          }),
          Effect.provide(harness.layer),
          Effect.result,
        ),
      );
      expect(result._tag).toBe(failDrain ? "Failure" : "Success");
      expect(harness.sessions.map(({ spec }) => spec)).toEqual(
        failDrain ? oldPlan.fileSync.map(({ session }) => session) : [],
      );
      expect(harness.applied()).toEqual(failDrain ? appliedPlanRecord(oldPlan) : undefined);
      expect(harness.cleanedPlans).toEqual(failDrain ? [] : [appliedPlanRecord(oldPlan)]);
      // No later command runs under the old name, so nothing else would drop its engine record.
      expect(harness.phase()).toBe(failDrain ? "active" : leavesContainer ? "completed" : "absent");
      expect(harness.events.filter((event) => event._tag === "message.info")).toHaveLength(failDrain ? 0 : 1);
      expect(harness.events.filter((event) => event._tag === "message.warn")).toHaveLength(0);
    } finally {
      rmSync(harness.userDataRoot, { recursive: true, force: true });
    }
  },
);
