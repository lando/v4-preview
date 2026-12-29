import { sqliteSnapshotStore } from "@lando/data-mover/snapshot-paths";
import { StateStoreError } from "@lando/sdk/errors";
import { type AppliedAppPlan, planAppIdentity } from "@lando/sdk/schema";
import { RuntimeProviderRegistry, StateStore, physicalVolumeLockKey } from "@lando/sdk/services";
import { Effect } from "effect";
import { createAppCheckpoint } from "../../src/operations/app-checkpoint.ts";
import { checkpointPlan } from "./checkpoint-plan-fixture.ts";

export const path = "data/example.sqlite";
export const file = sqliteSnapshotStore(path);

// Commit real archives and pins while the app still treats the volume as generic data.
export const beforeDeclaration = (plan: AppliedAppPlan, stores: readonly string[]) =>
  Effect.flatMap(RuntimeProviderRegistry, (registry) =>
    createAppCheckpoint({ stores }).pipe(
      Effect.provideService(RuntimeProviderRegistry, {
        ...registry,
        resolveAppliedPlan: () => Effect.succeed(checkpointPlan(plan.root, "volumes")),
      }),
    ),
  );

export const busy = new StateStoreError({
  reason: "lock",
  operation: "withLock",
  lockFailure: "timeout",
  remediation: "Wait for the SQLite command to finish.",
});

export const busyFile = (plan: AppliedAppPlan, store = file) => {
  const key = physicalVolumeLockKey(`sql-sqlite:${planAppIdentity(plan).ownerKey}:${store}`);
  return <A, E, R>(body: Effect.Effect<A, E, R>) =>
    Effect.flatMap(StateStore, (stateStore) =>
      body.pipe(
        Effect.provideService(StateStore, {
          ...stateStore,
          withLock: (lock, effect, options) =>
            lock === key ? Effect.fail(busy) : stateStore.withLock(lock, effect, options),
        }),
      ),
    );
};
