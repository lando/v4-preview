import {
  type GitWorktree,
  gitRemoveWorktree,
  recoverWorktreeRemoval,
  requireRemovableWorktree,
  verifyWorktreeIncarnation,
  worktreeIncarnation,
  worktreeRemovalFolder,
} from "@lando/git/worktrees";
import { findAppRoot } from "@lando/landofile/discovery";
import { isPathWithin } from "@lando/paths";
import type { DestroyAppOptions } from "@lando/sdk/app";
import { AppWorktreeError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  type AppWorktreeDestroyResult,
  type AppWorktreeListResult,
  type DestroyWorktreeOptions,
  planAppIdentity,
} from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect } from "effect";
import { observeCommandWarning } from "../services/command-warnings.ts";
import { withAppMutationLock } from "./app-mutation-lock.ts";
import { canonicalAppRoot } from "./app-root-identity.ts";
import { appliedStateTarget } from "./applied-state-target.ts";
import { destroyApp } from "./destroy.ts";
import { type DestroyPlan, planDestroy, previewDestroy } from "./destroy-preview.ts";
import { observeHostInventory } from "./host-inventory.ts";
import { withRecoveryEvents } from "./recovery-events.ts";
import { proveWorktreeLocal, readLocalWorktree } from "./worktree-local.ts";
import { observeWorktrees } from "./worktree-observation.ts";
import {
  type WorktreeRepository,
  inWorktreeTarget,
  pinWorktreeTarget,
  readWorktreeRepository,
  verifyLinkedWorktree,
  withWorktreeRepository,
  worktreeGitHost,
  worktreePath,
} from "./worktree-repository.ts";
import { normalizeWorktreeSlug } from "./worktree-request.ts";
import { refuseWorktreeTeardownHooks } from "./worktree-teardown-hooks.ts";

export { createAppWorktree } from "./worktree-create.ts";

export const listAppWorktrees = Effect.fn("AppWorktree.list")(function* () {
  const { trees } = yield* readWorktreeRepository();
  return { worktrees: yield* observeWorktrees(trees) } satisfies AppWorktreeListResult;
});

const selectWorktree = Effect.fnUntraced(function* (repository: WorktreeRepository, name: string) {
  const path = yield* worktreePath(repository, name);
  const byPath = repository.trees.find((tree) => tree.path === path);
  if (byPath !== undefined) return { target: byPath, inventory: undefined };

  const inventory = yield* observeHostInventory({ retryCommand: "lando worktree:destroy" });
  const slug = normalizeWorktreeSlug(name);
  const matches: GitWorktree[] = [];
  const recordPaths = repository.trees.map(({ path }) => path);
  for (const tree of repository.trees) {
    const localRoot = tree.prunable
      ? yield* worktreeRemovalFolder(tree, recordPaths, repository.commonDir)
      : tree.path;
    const local = yield* readLocalWorktree(localRoot).pipe(Effect.catch(() => Effect.succeed(undefined)));
    const storedSlug = local?.["x-lando-worktree"].slug;
    if (
      local?.name === name ||
      storedSlug === name ||
      (slug !== undefined && storedSlug === slug) ||
      inventory.appliedPlans.some((plan) => planAppIdentity(plan).appRoot === tree.path && plan.name === name)
    ) {
      matches.push(tree);
    }
  }
  const selected = matches[0];
  if (selected !== undefined && matches.length === 1) return { target: selected, inventory };
  return yield* new AppWorktreeError({
    reason: matches.length === 0 ? "not-found" : "ambiguous-target",
    message:
      matches.length === 0
        ? "No worktree matches that exact name or path."
        : "More than one worktree matches that name.",
    remediation: "Use the exact checkout path shown by `lando worktree:list`.",
  });
});

const preflightDestroy = Effect.fnUntraced(function* (
  repository: WorktreeRepository,
  target: GitWorktree,
  input: DestroyWorktreeOptions,
) {
  const root = AbsolutePath.make(target.path);
  const source = yield* canonicalAppRoot((yield* findAppRoot()) ?? repository.checkout.path);
  const pinned = yield* pinWorktreeTarget(AbsolutePath.make(source), root);
  yield* verifyLinkedWorktree(repository, target);
  if (input.removeGitWorktree === true && isPathWithin(target.path, repository.cwd))
    return yield* new AppWorktreeError({
      reason: "calling-checkout",
      path: target.path,
      message: "Cannot remove the Git worktree containing the calling directory.",
      remediation: "Change to a different checkout before removing the Git worktree.",
    });
  const reviewed = yield* worktreeIncarnation(target, repository.commonDir);
  if (input.removeGitWorktree !== true) return { pinned, reviewed };
  const host = yield* worktreeGitHost;
  const force = input.force === true;
  const managedLocal = force ? undefined : yield* proveWorktreeLocal(target.path);
  const removal = {
    root: repository.checkout.path,
    target,
    force,
    reviewed,
    host,
    ...(managedLocal === undefined ? {} : { managedLocal }),
  };
  yield* requireRemovableWorktree(host, removal);
  return { pinned, reviewed, removal };
});

const exactWorktreeTarget = Effect.fnUntraced(function* (root: AbsolutePath) {
  if ((yield* findAppRoot()) === root) return undefined;
  const plan = yield* (yield* RuntimeProviderRegistry).resolveAppliedPlan(root, undefined, "exact");
  if (plan !== undefined) return yield* appliedStateTarget(plan);
  return yield* new AppWorktreeError({
    reason: "missing-landofile",
    path: root,
    message: "There is no app Landofile or applied plan owned by this exact worktree root.",
    remediation: "Restore the checkout's Landofile. Use Git directly for a checkout that is not a Lando app.",
  });
});

const reviewDestroy = Effect.fnUntraced(function* (input: DestroyWorktreeOptions, recover = false) {
  let repository = yield* readWorktreeRepository();
  let selected: Effect.Success<ReturnType<typeof selectWorktree>>;
  if (recover && input.removeGitWorktree === true) {
    const host = yield* worktreeGitHost;
    const recovered = yield* withWorktreeRepository(repository, (current) =>
      Effect.gen(function* () {
        const chosen = yield* selectWorktree(current, input.name);
        yield* recoverWorktreeRemoval(host, {
          root: current.checkout.path,
          path: chosen.target.path,
        });
        const nextRepository = yield* readWorktreeRepository();
        return { repository: nextRepository, selected: yield* selectWorktree(nextRepository, input.name) };
      }),
    );
    repository = recovered.repository;
    selected = recovered.selected;
  } else selected = yield* selectWorktree(repository, input.name);
  const { target, inventory } = selected;
  const { pinned, reviewed, removal } = yield* preflightDestroy(repository, target, input);
  const options = {
    volumes: input.volumes === true || input.purge === true,
    purgeSnapshots: input.purge === true,
  };
  const plan = planDestroy(
    {
      kind: "worktree",
      path: pinned.targetRoot,
      head: target.head,
      ...(target.branch === undefined ? {} : { branch: target.branch }),
      checkout: removal === undefined ? "keep" : removal.force ? "force-remove" : "remove",
      branches: "keep",
    },
    options,
  );
  return { repository, target, pinned, reviewed, removal, inventory, plan, options };
});

export const previewAppWorktreeDestroy = Effect.fn("AppWorktree.previewDestroy")(function* (
  input: DestroyWorktreeOptions,
) {
  const { pinned, plan, inventory } = yield* reviewDestroy(input);
  return yield* inWorktreeTarget(
    pinned,
    exactWorktreeTarget(pinned.targetRoot).pipe(Effect.andThen(previewDestroy(plan, inventory))),
  );
});

const destroyExactWorktree = Effect.fnUntraced(function* (
  root: AbsolutePath,
  options: DestroyAppOptions,
  removingCheckout: boolean,
) {
  const registry = yield* RuntimeProviderRegistry;
  const teardown = exactWorktreeTarget(root).pipe(Effect.flatMap((target) => destroyApp(options, target)));
  const {
    value,
    reported: routesRetained,
    omitted,
  } = yield* observeCommandWarning("LANDO_ROUTES_NOT_WITHDRAWN", teardown);
  if (removingCheckout) {
    // Ordinary destroy can succeed with skipped cleanup. Its warning is the only route withdrawal receipt.
    if (
      value.skipped?.length ||
      omitted > 0 ||
      routesRetained ||
      (yield* registry.resolveAppliedPlan(root, undefined, "exact")) !== undefined
    )
      return yield* new AppWorktreeError({
        reason: "teardown-incomplete",
        path: root,
        message: "Lando teardown could not verify all requested cleanup; the Git worktree was retained.",
        remediation: "Resolve the cleanup warnings and retry from another checkout.",
      });
  }
  return value;
});

export const destroyAppWorktree = Effect.fn("AppWorktree.destroy")(function* <E, R>(
  input: DestroyWorktreeOptions,
  confirm?: (plan: DestroyPlan) => Effect.Effect<void, E, R>,
) {
  const { repository, target, pinned, reviewed, removal, options, plan } = yield* reviewDestroy(input, true);
  const root = pinned.targetRoot;
  yield* confirm?.(plan) ?? Effect.void;
  // Only --yes and library calls authorize skipping backup steps. The checkout question doesn't.
  const execution = { ...options, yes: confirm === undefined };

  return yield* withWorktreeRepository(repository, (current) =>
    withAppMutationLock(
      { kind: "user", id: target.path, root: target.path },
      Effect.gen(function* () {
        yield* verifyLinkedWorktree(current, target);
        if (removal !== undefined) yield* requireRemovableWorktree(removal.host, removal);
        yield* verifyWorktreeIncarnation(target, current.commonDir, reviewed);
        if (removal !== undefined && !removal.force)
          yield* inWorktreeTarget(pinned, refuseWorktreeTeardownHooks(root));
        return yield* withRecoveryEvents(
          "worktree-destroy",
          Effect.gen(function* () {
            const teardown = yield* inWorktreeTarget(
              pinned,
              destroyExactWorktree(root, execution, removal !== undefined),
            );
            if (removal !== undefined) yield* gitRemoveWorktree(removal.host, { ...removal, reviewed });
            return {
              ...teardown,
              path: target.path,
              removedGitWorktree: removal !== undefined,
            } satisfies AppWorktreeDestroyResult;
          }),
          ({ path, removedGitWorktree }) => ({
            message: removedGitWorktree
              ? "Worktree teardown finished and the Git checkout was removed."
              : "Worktree teardown finished and the Git checkout was retained.",
            context: { path, removedGitWorktree: String(removedGitWorktree) },
          }),
        );
      }),
    ),
  );
});
