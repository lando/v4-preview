import {
  createAppWorktree,
  destroyAppWorktree,
  listAppWorktrees,
} from "@lando/engine/operations/app-worktree";
import {
  AppWorktreeDestroyResult,
  AppWorktreeInfo,
  AppWorktreeListResult,
  type CreateWorktreeOptions,
} from "@lando/sdk/schema";
import { Effect } from "effect";
import { builtInMeta } from "../built-in-command-meta";
import { renderWorktreeCreated, renderWorktreeDestroyed, renderWorktreeList } from "../commands/app-worktree";
import { maskedResultText } from "../diagnostic-report";
import type { LandoCommandSpec } from "../spec/command-spec";
import { booleanFlag, specFlagsOf, stringArrayFlag, stringFlag } from "../spec/input-coercion";
import { confirmSelectedAppMutation, requireAppCommandArg } from "./app-recovery-input";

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
  resultSchema: AppWorktreeDestroyResult,
  run: Effect.fn("WorktreeDestroyCommand.run")(function* (input: unknown) {
    const name = yield* requireAppCommandArg(input, destroyId, "name");
    const flags = specFlagsOf(input);
    return yield* Effect.scoped(
      destroyAppWorktree(
        {
          name,
          removeGitWorktree: booleanFlag(flags, "remove-git-worktree"),
          force: booleanFlag(flags, "force"),
          volumes: booleanFlag(flags, "volumes"),
          purge: booleanFlag(flags, "purge"),
        },
        booleanFlag(flags, "yes") ? undefined : confirmSelectedAppMutation(input, destroyId),
      ),
    );
  }),
  render: (_result, _input, ctx) => maskedResultText(renderWorktreeDestroyed, ctx),
} satisfies LandoCommandSpec<AppWorktreeDestroyResult>;
