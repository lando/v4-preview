import {
  createAppWorktree,
  destroyAppWorktree,
  listAppWorktrees,
  previewAppWorktreeDestroy,
} from "@lando/engine/operations/app-worktree";
import {
  AppWorktreeDestroyResult,
  AppWorktreeInfo,
  AppWorktreeListResult,
  type CreateWorktreeOptions,
  DestroyPreview,
} from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { builtInMeta } from "../built-in-command-meta";
import { renderWorktreeCreated, renderWorktreeDestroyed, renderWorktreeList } from "../commands/app-worktree";
import { destroyQuestion, renderDestroyPreview } from "../commands/destroy-preview";
import { maskedResultText } from "../diagnostic-report";
import { confirmCommand } from "../require-confirmation";
import type { LandoCommandSpec } from "../spec/command-spec";
import { booleanFlag, specFlagsOf, stringArrayFlag, stringFlag } from "../spec/input-coercion";
import { requireAppCommandArg } from "./app-recovery-input";

const createId = "app:worktree:create";
const worktreeCreateOptionsFromInput = Effect.fnUntraced(function* (input: unknown) {
  const name = yield* requireAppCommandArg(input, createId, "name");
  const flags = specFlagsOf(input);
  const branch = stringFlag(flags, "branch");
  const fromRef = stringFlag(flags, "from-ref");
  const path = stringFlag(flags, "path");
  const fromCheckpoint = stringFlag(flags, "from-checkpoint");
  const profiles = stringArrayFlag(flags, "profile");
  return {
    name,
    ...(branch === undefined ? {} : { branch }),
    ...(fromRef === undefined ? {} : { fromRef }),
    ...(path === undefined ? {} : { path }),
    ...(fromCheckpoint === undefined ? {} : { fromCheckpoint }),
    ...(profiles.length === 0 ? {} : { profiles }),
    adopt: booleanFlag(flags, "adopt"),
    copyLocal: booleanFlag(flags, "copy-local"),
    start: booleanFlag(flags, "start"),
    seedData: booleanFlag(flags, "seed-data"),
  } satisfies CreateWorktreeOptions;
});

export const worktreeCreateSpec = {
  ...builtInMeta(createId),
  resultSchema: AppWorktreeInfo,
  run: Effect.fn("WorktreeCreateCommand.run")(function* (input: unknown) {
    const options = yield* worktreeCreateOptionsFromInput(input);
    return yield* Effect.scoped(createAppWorktree(options));
  }),
  render: renderWorktreeCreated,
} satisfies LandoCommandSpec<AppWorktreeInfo>;

export const worktreeListSpec = {
  ...builtInMeta("app:worktree:list"),
  resultSchema: AppWorktreeListResult,
  run: () => Effect.scoped(listAppWorktrees()),
  render: renderWorktreeList,
} satisfies LandoCommandSpec<AppWorktreeListResult>;

const destroyId = "app:worktree:destroy";
export const worktreeDestroySpec = {
  ...builtInMeta(destroyId),
  resultSchema: Schema.Union([DestroyPreview, AppWorktreeDestroyResult]),
  run: Effect.fn("WorktreeDestroyCommand.run")(function* (input: unknown) {
    const name = yield* requireAppCommandArg(input, destroyId, "name");
    const flags = specFlagsOf(input);
    const options = {
      name,
      removeGitWorktree: booleanFlag(flags, "remove-git-worktree"),
      force: booleanFlag(flags, "force"),
      volumes: booleanFlag(flags, "volumes"),
      purge: booleanFlag(flags, "purge"),
    };
    if (booleanFlag(flags, "dry-run")) return yield* Effect.scoped(previewAppWorktreeDestroy(options));
    return yield* Effect.scoped(
      destroyAppWorktree(
        options,
        booleanFlag(flags, "yes")
          ? undefined
          : (plan) => confirmCommand(input, { commandId: destroyId, ...destroyQuestion(plan) }),
      ),
    );
  }),
  render: (result, _input, ctx) =>
    "dryRun" in result ? renderDestroyPreview(result) : maskedResultText(renderWorktreeDestroyed, ctx),
} satisfies LandoCommandSpec<DestroyPreview | AppWorktreeDestroyResult>;
