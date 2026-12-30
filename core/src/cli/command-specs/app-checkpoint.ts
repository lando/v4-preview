import {
  createAppCheckpoint,
  listAppCheckpoints,
  pruneAppCheckpoints,
  removeAppCheckpoint,
  restoreAppCheckpoint,
} from "@lando/engine/operations/app-checkpoint";
import { CommandInputValidationError } from "@lando/sdk/errors";
import {
  AppCheckpointInfo,
  AppCheckpointListResult,
  AppCheckpointRemovalResult,
  AppCheckpointRestoreResult,
} from "@lando/sdk/schema";
import { Effect, Predicate } from "effect";
import { builtInMeta } from "../built-in-command-meta";
import {
  renderCheckpointCreated,
  renderCheckpointList,
  renderCheckpointRemoval,
  renderCheckpointRestore,
} from "../commands/app-checkpoint";
import type { LandoCommandSpec } from "../spec/command-spec";
import { booleanFlag, specFlagsOf, stringArrayFlag, stringFlag } from "../spec/input-coercion";
import { confirmSelectedAppMutation, requireAppCommandArg } from "./app-recovery-input";

const checkpointCreateOptionsFromInput = (input: unknown) => {
  const flags = specFlagsOf(input);
  const label = stringFlag(flags, "label");
  const note = stringFlag(flags, "note");
  const services = stringArrayFlag(flags, "service");
  const stores = stringArrayFlag(flags, "store");
  const nativeSelection =
    (services.length > 0 || stores.length > 0) &&
    Predicate.isObject(input) &&
    "hostIo" in input &&
    input.hostIo === "cli";
  return {
    ...(label === undefined ? {} : { label }),
    ...(note === undefined ? {} : { note }),
    ...(services.length === 0 ? {} : { services }),
    ...(stores.length === 0 ? {} : { stores }),
    allowAgentState: nativeSelection,
  };
};

export const checkpointCreateSpec = {
  ...builtInMeta("app:checkpoint:create"),
  resultSchema: AppCheckpointInfo,
  run: (input) => Effect.scoped(createAppCheckpoint(checkpointCreateOptionsFromInput(input))),
  render: renderCheckpointCreated,
} satisfies LandoCommandSpec<AppCheckpointInfo>;

export const checkpointListSpec = {
  ...builtInMeta("app:checkpoint:list"),
  resultSchema: AppCheckpointListResult,
  run: () => Effect.scoped(listAppCheckpoints()),
  render: renderCheckpointList,
} satisfies LandoCommandSpec<AppCheckpointListResult>;

const pruneId = "app:checkpoint:prune";
export const checkpointPruneSpec = {
  ...builtInMeta(pruneId),
  resultSchema: AppCheckpointRemovalResult,
  run: Effect.fn("CheckpointPruneCommand.run")(function* (input: unknown) {
    const flags = specFlagsOf(input);
    const keepLatest = flags["keep-latest"];
    if (typeof keepLatest !== "number") {
      return yield* new CommandInputValidationError({
        target: pruneId,
        kind: "flag",
        field: "keep-latest",
        reason: "invalid",
        message: "--keep-latest must be a non-negative integer.",
        remediation: "Pass --keep-latest with the number of newest checkpoints to keep.",
      });
    }
    return yield* Effect.scoped(
      pruneAppCheckpoints(
        { keepLatest, recovery: booleanFlag(flags, "recovery") },
        confirmSelectedAppMutation(input, pruneId),
      ),
    );
  }),
  render: renderCheckpointRemoval,
} satisfies LandoCommandSpec<AppCheckpointRemovalResult>;

const removeId = "app:checkpoint:remove";
export const checkpointRemoveSpec = {
  ...builtInMeta(removeId),
  resultSchema: AppCheckpointRemovalResult,
  run: Effect.fn("CheckpointRemoveCommand.run")(function* (input: unknown) {
    const reference = yield* requireAppCommandArg(input, removeId, "reference");
    return yield* Effect.scoped(
      removeAppCheckpoint({ reference }, confirmSelectedAppMutation(input, removeId)),
    );
  }),
  render: renderCheckpointRemoval,
} satisfies LandoCommandSpec<AppCheckpointRemovalResult>;

const restoreId = "app:checkpoint:restore";
export const checkpointRestoreSpec = {
  ...builtInMeta(restoreId),
  resultSchema: AppCheckpointRestoreResult,
  run: Effect.fn("CheckpointRestoreCommand.run")(function* (input: unknown) {
    const reference = yield* requireAppCommandArg(input, restoreId, "reference");
    const flags = specFlagsOf(input);
    const services = stringArrayFlag(flags, "service");
    return yield* Effect.scoped(
      restoreAppCheckpoint(
        {
          reference,
          ...(services.length === 0 ? {} : { services }),
          noSnapshot: booleanFlag(flags, "no-snapshot"),
        },
        booleanFlag(flags, "yes") ? undefined : confirmSelectedAppMutation(input, restoreId),
      ),
    );
  }),
  render: renderCheckpointRestore,
} satisfies LandoCommandSpec<AppCheckpointRestoreResult>;
