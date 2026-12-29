import {
  createAppWorktree,
  destroyAppWorktree,
  listAppWorktrees,
} from "@lando/engine/operations/app-worktree";
import { provideRuntime } from "@lando/engine/runtime/observability";
import { withAppDiscovery } from "@lando/landofile/operation-discovery";
import type { WorktreesApi } from "@lando/sdk/app";
import { mapFailures } from "@lando/sdk/command-result";
import { AppWorktreeError, LandofileFormConflictError } from "@lando/sdk/errors";
import type { BootstrapLevel, CreateWorktreeOptions, DestroyWorktreeOptions } from "@lando/sdk/schema";
import { RuntimeCwd } from "@lando/sdk/services";
import { Context, Effect, type Scope } from "effect";
import type { AppRuntimeServices } from "../runtime/layer";

export const bindWorktrees = (context: Context.Context<AppRuntimeServices>): WorktreesApi => {
  const cwd = Context.get(context, RuntimeCwd);
  const run = <A, E>(operation: Effect.Effect<A, E, AppRuntimeServices | Scope.Scope>) =>
    provideRuntime(
      Effect.scoped(withAppDiscovery(cwd, operation)).pipe(
        mapFailures((cause) =>
          cause instanceof AppWorktreeError || cause instanceof LandofileFormConflictError
            ? cause
            : new AppWorktreeError({
                message: "The worktree operation failed.",
                remediation: "Inspect the underlying failure, address it, and retry the worktree operation.",
                cause,
              }),
        ),
      ),
      context,
    );
  return {
    create: Effect.fn("LandoRuntime.worktrees.create")((input: CreateWorktreeOptions) =>
      run(createAppWorktree(input)),
    ),
    list: Effect.fn("LandoRuntime.worktrees.list")(() => run(listAppWorktrees())),
    destroy: Effect.fn("LandoRuntime.worktrees.destroy")((input: DestroyWorktreeOptions) =>
      run(destroyAppWorktree(input)),
    ),
  };
};

export const unavailableWorktrees = (bootstrap: BootstrapLevel): WorktreesApi => {
  const fail = () =>
    Effect.fail(
      new AppWorktreeError({
        message: `The "${bootstrap}" runtime cannot manage worktrees.`,
        remediation: 'Open the runtime with bootstrap: "app" or bootstrap: "scratch".',
        reason: "bootstrap",
      }),
    );
  return { create: fail, list: fail, destroy: fail };
};
