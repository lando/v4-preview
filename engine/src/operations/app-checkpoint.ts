import { listCheckpoints, resolveCheckpoint, resolveCheckpointRemoval } from "@lando/data-mover/checkpoints";
import { RedactionService, createStandaloneRedactor } from "@lando/redaction/service";
import { AppCheckpointConflictError } from "@lando/sdk/errors";
import { quoteProjectText } from "@lando/sdk/renderer";
import {
  type AppCheckpointInfo,
  type AppCheckpointListResult,
  type AppIdentity,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect, Option, Result } from "effect";
import { diagnosticRedactionOptions } from "../services/diagnostic-redaction.ts";
import { appLockTarget } from "./app-mutation-lock.ts";
import { captureManualCheckpoint } from "./checkpoint-capture.ts";
import {
  checkpointOwner,
  withCheckpointOwnerLock,
  withCheckpointTarget,
  withCheckpointVolumes,
} from "./checkpoint-context.ts";
import { applyCheckpointRemovals, planCheckpointPrune } from "./checkpoint-removal.ts";
import { type RestoreAppCheckpointOptions, restoreCheckpoint } from "./checkpoint-restore.ts";
import {
  type CreateAppCheckpointOptions,
  checkpointRestoreIdentity,
  selectCheckpointRestore,
  selectCheckpointStores,
} from "./checkpoint-selection.ts";
import { checkpointStores, withCheckpointParticipant } from "./checkpoint-stores.ts";
import { withRecoveryEvents } from "./recovery-events.ts";

type Confirm<E, R> = (description: string) => Effect.Effect<void, E, R>;

export const createAppCheckpoint = Effect.fn("AppCheckpoint.create")(function* (
  input: CreateAppCheckpointOptions = {},
) {
  const owner = yield* checkpointOwner();
  const selection = input.services?.length || input.stores?.length ? "explicit" : "all-eligible";
  return yield* withCheckpointOwnerLock(
    owner,
    withCheckpointTarget(owner, "create", (target) =>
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
    ).pipe(withCheckpointParticipant),
  );
});

// resolveAppliedPlan can inspect live workloads. Listing and confirmation use only local records.
const localCheckpointPlan = Effect.fnUntraced(function* (owner: AppIdentity) {
  const registry = yield* RuntimeProviderRegistry;
  const plans = (yield* registry.appliedPlansFor(owner.appRoot)).filter(
    (plan) => appLockTarget(plan).kind === "user",
  );
  const [plan] = plans;
  if (plan === undefined || planAppIdentity(plan).ownerKey !== owner.ownerKey)
    return yield* new AppCheckpointConflictError({
      reason: "app-not-applied",
      message: "No applied app plan was found for this root.",
      remediation: "Run `lando start` in the app before restoring its stores.",
    });
  if (plans.length > 1)
    return yield* new AppCheckpointConflictError({
      reason: "ambiguous-app",
      message: "Multiple applied app plans were found for this root.",
      remediation: "Resolve the conflicting app placements before restoring a checkpoint.",
    });
  return plan;
});

const describeCheckpoints = Effect.fnUntraced(function* (checkpoints: readonly AppCheckpointInfo[]) {
  const [first] = checkpoints;
  if (first === undefined) return [];
  const warn = (reason: string, message: string) =>
    checkpoints.map((checkpoint) => ({ ...checkpoint, restoreIssue: { reason, message } }));
  const applied = yield* Effect.result(localCheckpointPlan(first.owner));
  if (Result.isFailure(applied)) {
    const error = applied.failure;
    return error instanceof AppCheckpointConflictError
      ? warn(error.reason ?? "applied-plan-unavailable", error.message)
      : warn("applied-plan-unavailable", "Could not read the applied app plan.");
  }
  const plan = applied.success;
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
      const { reason, message, remediation } = selection.failure;
      return {
        ...checkpoint,
        restoreIssue: {
          reason: reason ?? "store-selection",
          message: reason === "overlapping-stores" ? `${message} ${remediation}` : message,
        },
      };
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
}, withCheckpointParticipant);

const previewRestore = Effect.fnUntraced(function* (
  checkpoint: AppCheckpointInfo,
  input: RestoreAppCheckpointOptions,
) {
  const plan = yield* localCheckpointPlan(checkpoint.owner);
  if (checkpoint.dataName !== planDataId(plan))
    return yield* new AppCheckpointConflictError({
      checkpointId: checkpoint.id,
      reason: "data-identity",
      message: "The checkpoint belongs to a different app data identity.",
      remediation: "Choose a checkpoint for this app's current data.",
    });
  const inventory = yield* checkpointStores(plan);
  const selection = yield* selectCheckpointRestore(checkpoint, inventory, input.services ?? []);
  const stores = selection.map(({ store }) => store);
  const redaction = yield* Effect.serviceOption(RedactionService);
  const options = yield* diagnosticRedactionOptions();
  const redactor = Option.isSome(redaction)
    ? yield* redaction.value.forProfile("secrets", options)
    : createStandaloneRedactor("secrets", options);
  const show = (value: string) => quoteProjectText(redactor.redactString(value));
  const label = checkpoint.label === undefined ? "" : ` (label: ${show(checkpoint.label)})`;
  const question = [
    input.noSnapshot === true
      ? "No recovery checkpoint will be saved (--no-snapshot)."
      : "Lando will save a recovery checkpoint first (pre-restore).",
    `Replace the current data in these stores with checkpoint ${checkpoint.id}${label}?`,
    ...stores.map((store) => {
      const holders = store.holders.map(show).join(", ");
      const name = show(store.store);
      if (store.kind !== "sqlite") return `  ${name} (used by ${holders})`;
      const volume = store.physical === undefined ? "" : ` on volume ${show(store.physical)}`;
      return `  SQLite file ${show(store.path)}${volume} (store ${name}, used by ${holders})`;
    }),
  ].join("\n");
  return { question, identity: checkpointRestoreIdentity(plan, stores) };
});

export const restoreAppCheckpoint = Effect.fn("AppCheckpoint.restore")(function* <E = never, R = never>(
  request: RestoreAppCheckpointOptions,
  confirm?: Confirm<E, R>,
) {
  const input = confirm === undefined ? request : { ...request, services: [...(request.services ?? [])] };
  const owner = yield* checkpointOwner();
  const { checkpoint, preview } = yield* withCheckpointOwnerLock(
    owner,
    Effect.gen(function* () {
      const checkpoint = yield* resolveCheckpoint(owner, input.reference);
      const preview = confirm === undefined ? undefined : yield* previewRestore(checkpoint, input);
      return { checkpoint, preview };
    }),
  );
  if (preview !== undefined && confirm !== undefined) yield* confirm(preview.question);
  return yield* withCheckpointOwnerLock(
    owner,
    withCheckpointTarget(owner, "restore", (target) =>
      restoreCheckpoint(checkpoint, target, input, preview?.identity),
    ),
  );
}, withCheckpointParticipant);

export const removeAppCheckpoint = Effect.fn("AppCheckpoint.remove")(function* <E = never, R = never>(
  input: { readonly reference: string },
  confirm?: Confirm<E, R>,
) {
  const owner = yield* checkpointOwner();
  const checkpoint = yield* withCheckpointOwnerLock(owner, resolveCheckpointRemoval(owner, input.reference));
  yield* confirm?.(`Remove checkpoint ${checkpoint.id} and its unshared snapshots?`) ?? Effect.void;
  return yield* applyCheckpointRemovals(owner, { selected: [checkpoint], pending: [] });
});

const pruneQuestion = (kind: AppCheckpointInfo["recoveryReason"], selected: readonly AppCheckpointInfo[]) => {
  // Plain refusals show 20 steps of 300 characters, tighter than JSON and interactive prompts.
  // Reserve one line for the question and one for the omitted count. Seven UUIDs fit per step.
  const perLine = 7;
  const shown = selected.slice(0, 18 * perLine).map(({ id }) => id);
  const count = selected.length;
  const lines = [
    `Remove ${count} ${kind} ${count === 1 ? "checkpoint and its" : "checkpoints and their"} unshared snapshots?`,
  ];
  for (let index = 0; index < shown.length; index += perLine)
    lines.push(shown.slice(index, index + perLine).join(", "));
  const omitted = count - shown.length;
  if (omitted > 0)
    lines.push(`${omitted} checkpoint ${omitted === 1 ? "ID" : "IDs"} omitted from this list.`);
  return lines.join("\n");
};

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
  const kind = input.recovery === true ? "pre-restore" : "manual";
  const plan = yield* withCheckpointOwnerLock(owner, planCheckpointPrune(owner, kind, input.keepLatest));
  if (plan.selected.length > 0 && confirm) yield* confirm(pruneQuestion(kind, plan.selected));
  return yield* applyCheckpointRemovals(owner, plan);
});
