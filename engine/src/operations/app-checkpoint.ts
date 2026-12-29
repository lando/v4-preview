import {
  deleteCheckpoint,
  listCheckpoints,
  recoverCheckpointRemovals,
  resolveCheckpoint,
  resolveCheckpointRemoval,
} from "@lando/data-mover/checkpoints";
import { AppCheckpointConflictError } from "@lando/sdk/errors";
import {
  type AppCheckpointInfo,
  type AppCheckpointListResult,
  type AppCheckpointRemovalResult,
  planDataId,
} from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect, Result } from "effect";
import { appLockTarget } from "./app-mutation-lock.ts";
import { captureManualCheckpoint } from "./checkpoint-capture.ts";
import {
  checkpointOwner,
  withCheckpointOwnerLock,
  withCheckpointTarget,
  withCheckpointVolumes,
} from "./checkpoint-context.ts";
import { type RestoreAppCheckpointOptions, restoreCheckpoint } from "./checkpoint-restore.ts";
import {
  type CreateAppCheckpointOptions,
  selectCheckpointRestore,
  selectCheckpointStores,
} from "./checkpoint-selection.ts";
import { checkpointStores } from "./checkpoint-stores.ts";
import { withRecoveryEvents } from "./recovery-events.ts";

type Confirm<E, R> = (description: string) => Effect.Effect<void, E, R>;

export const createAppCheckpoint = Effect.fn("AppCheckpoint.create")(function* (
  input: CreateAppCheckpointOptions = {},
) {
  const owner = yield* checkpointOwner();
  const selection = input.services?.length || input.stores?.length ? "explicit" : "all-eligible";
  return yield* withCheckpointOwnerLock(
    owner,
    withCheckpointTarget(owner, (target) =>
      Effect.gen(function* () {
        const inventory = yield* checkpointStores(target.plan);
        const stores = yield* selectCheckpointStores(inventory, input);
        return yield* withCheckpointVolumes(target, { stores, inventory }, (locked) =>
          withRecoveryEvents(
            "checkpoint-create",
            captureManualCheckpoint(locked, { ...input, stores, selection }),
            ({ id }) => ({ message: `Checkpoint ${id} was saved.`, context: { checkpointId: id } }),
          ),
        );
      }),
    ),
  );
});

const describeCheckpoints = Effect.fnUntraced(function* (checkpoints: readonly AppCheckpointInfo[]) {
  const [first] = checkpoints;
  if (first === undefined) return [];
  const warn = (reason: string, message: string) =>
    checkpoints.map((checkpoint) => ({ ...checkpoint, restoreIssue: { reason, message } }));
  const registry = yield* RuntimeProviderRegistry;
  const applied = yield* Effect.result(registry.appliedPlansFor(first.owner.appRoot));
  if (Result.isFailure(applied))
    return warn("applied-plan-unavailable", "Could not read the applied app plan.");
  const plans = applied.success.filter((plan) => appLockTarget(plan).kind === "user");
  const [plan] = plans;
  if (plan === undefined) return warn("app-not-applied", "No applied app plan was found for this root.");
  if (plans.length > 1) return warn("ambiguous-app", "Multiple applied app plans were found for this root.");
  if (plan.fileSync.length > 0)
    return warn("accelerated-file-sync", "Restore requires ordinary bind mounts, not accelerated file sync.");
  const stores = yield* Effect.result(checkpointStores(plan));
  const dataName = planDataId(plan);
  return yield* Effect.forEach(
    checkpoints,
    Effect.fnUntraced(function* (checkpoint) {
      if (checkpoint.dataName !== dataName)
        return {
          ...checkpoint,
          restoreIssue: { reason: "data-identity", message: "The app data identity has changed." },
        };
      if (Result.isFailure(stores)) {
        const { reason, message } = stores.failure;
        return { ...checkpoint, restoreIssue: { reason: reason ?? "store-inventory", message } };
      }
      const selection = yield* Effect.result(selectCheckpointRestore(checkpoint, stores.success, []));
      if (Result.isSuccess(selection)) return checkpoint;
      const { reason, message } = selection.failure;
      return { ...checkpoint, restoreIssue: { reason: reason ?? "store-selection", message } };
    }),
  );
});

export const listAppCheckpoints = Effect.fn("AppCheckpoint.list")(function* () {
  const owner = yield* checkpointOwner();
  const checkpoints = yield* withCheckpointOwnerLock(
    owner,
    listCheckpoints(owner).pipe(Effect.flatMap(describeCheckpoints)),
  );
  return { checkpoints } satisfies AppCheckpointListResult;
});

export const restoreAppCheckpoint = Effect.fn("AppCheckpoint.restore")(function* <E = never, R = never>(
  input: RestoreAppCheckpointOptions,
  confirm?: Confirm<E, R>,
) {
  const owner = yield* checkpointOwner();
  const checkpoint = yield* withCheckpointOwnerLock(owner, resolveCheckpoint(owner, input.reference));
  yield* confirm?.(
    `Restore checkpoint ${checkpoint.id}${input.noSnapshot === true ? " without capturing a recovery checkpoint" : ""}?`,
  ) ?? Effect.void;
  return yield* withCheckpointOwnerLock(
    owner,
    withCheckpointTarget(owner, (target) => restoreCheckpoint(checkpoint, target, input)),
  );
});

export const removeAppCheckpoint = Effect.fn("AppCheckpoint.remove")(function* <E = never, R = never>(
  input: { readonly reference: string },
  confirm?: Confirm<E, R>,
) {
  const owner = yield* checkpointOwner();
  const checkpoint = yield* withCheckpointOwnerLock(owner, resolveCheckpointRemoval(owner, input.reference));
  yield* confirm?.(`Remove checkpoint ${checkpoint.id} and its unshared snapshots?`) ?? Effect.void;
  yield* withCheckpointOwnerLock(owner, deleteCheckpoint(checkpoint));
  return { removed: [checkpoint.id] } satisfies AppCheckpointRemovalResult;
});

export const pruneAppCheckpoints = Effect.fn("AppCheckpoint.prune")(function* <E = never, R = never>(
  input: { readonly keepLatest: number; readonly recovery?: boolean },
  confirm?: Confirm<E, R>,
) {
  if (!Number.isSafeInteger(input.keepLatest) || input.keepLatest < 0)
    return yield* new AppCheckpointConflictError({
      reason: "keep-latest",
      message: "The number of checkpoints to keep must be a nonnegative integer.",
      remediation: "Specify a valid count with --keep-latest.",
    });
  const owner = yield* checkpointOwner();
  const current = yield* withCheckpointOwnerLock(owner, listCheckpoints(owner));
  const kind = input.recovery === true ? "pre-restore" : "manual";
  const selected = current.filter(({ recoveryReason }) => recoveryReason === kind).slice(input.keepLatest);
  const removed = selected.map(({ id }) => id);
  if (selected.length > 0)
    yield* confirm?.(`Remove ${kind} checkpoints ${removed.join(", ")} and their unshared snapshots?`) ??
      Effect.void;
  yield* withCheckpointOwnerLock(
    owner,
    Effect.forEach(selected, deleteCheckpoint, { discard: true }).pipe(
      Effect.andThen(recoverCheckpointRemovals(owner, kind)),
    ),
  );
  return { removed } satisfies AppCheckpointRemovalResult;
});
