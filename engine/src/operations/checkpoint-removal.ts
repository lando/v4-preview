import { deleteCheckpoint, listCheckpointRetirements, listCheckpoints } from "@lando/data-mover/checkpoints";
import { annotateFailureContext } from "@lando/sdk/command-result";
import type { AppCheckpointInfo, AppCheckpointRemovalResult, AppIdentity } from "@lando/sdk/schema";
import { Effect, Exit } from "effect";
import { withCheckpointOwnerLock } from "./checkpoint-context.ts";

type RemovalPlan = {
  readonly selected: readonly AppCheckpointInfo[];
  readonly pending: readonly AppCheckpointInfo[];
};

/** Freeze both sets under the owner lock. A retirement can still have a visible manifest. */
export const planCheckpointPrune = Effect.fnUntraced(function* (
  owner: AppIdentity,
  kind: AppCheckpointInfo["recoveryReason"],
  keepLatest: number,
) {
  const pending = (yield* listCheckpointRetirements(owner)).filter(
    ({ recoveryReason }) => recoveryReason === kind,
  );
  const retiring = new Set(pending.map(({ id }) => id));
  const selected = (yield* listCheckpoints(owner))
    .filter(({ id, recoveryReason }) => recoveryReason === kind && !retiring.has(id))
    .slice(keepLatest);
  return { selected, pending } satisfies RemovalPlan;
});

export const applyCheckpointRemovals = Effect.fnUntraced(function* (owner: AppIdentity, plan: RemovalPlan) {
  const removed: string[] = [];
  let cleanupPending: string | undefined;
  const remove = (resume: boolean) => (checkpoint: AppCheckpointInfo) =>
    deleteCheckpoint(checkpoint, {
      resume,
      onRetired: (id) => {
        cleanupPending = id;
      },
      onComplete: (id) => {
        removed.push(id);
        cleanupPending = undefined;
      },
    });
  const batch = withCheckpointOwnerLock(
    owner,
    Effect.forEach(plan.selected, remove(false), { discard: true }).pipe(
      Effect.andThen(Effect.forEach(plan.pending, remove(true), { discard: true })),
    ),
  );
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(restore(batch));
      if (Exit.isSuccess(exit)) return { removed } satisfies AppCheckpointRemovalResult;
      if (removed.length === 0 && cleanupPending === undefined) return yield* Effect.failCause(exit.cause);
      return yield* Effect.failCause(
        annotateFailureContext(exit.cause, {
          removed,
          cleanupPending: cleanupPending === undefined ? [] : [cleanupPending],
        }),
      );
    }),
  );
});
