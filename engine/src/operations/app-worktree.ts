import {
  type GitWorktree,
  gitRemoveWorktree,
  requireRemovableWorktree,
  verifyWorktreeIncarnation,
  worktreeIncarnation,
} from "@lando/git/worktrees";
import { findAppRoot } from "@lando/landofile/discovery";
import { isPathWithin } from "@lando/paths";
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
import { captureCommandWarnings } from "../services/command-warnings.ts";
import { republishCommandWarnings } from "../services/republish-command-warnings.ts";
import { withAppMutationLock } from "./app-mutation-lock.ts";
import { canonicalAppRoot } from "./app-root-identity.ts";
import { appliedStateTarget } from "./applied-state-target.ts";
import { destroyApp } from "./destroy.ts";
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
  if (byPath !== undefined) return byPath;

  const inventory = yield* observeHostInventory({ retryCommand: "lando worktree:destroy" });
  const slug = normalizeWorktreeSlug(name);
  const matches: GitWorktree[] = [];
  for (const tree of repository.trees) {
    const local = tree.prunable
      ? undefined
      : yield* readLocalWorktree(tree.path).pipe(Effect.catch(() => Effect.succeed(undefined)));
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
  if (selected !== undefined && matches.length === 1) return selected;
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
  const force = input.force === true;
  const managedLocal = force ? undefined : yield* proveWorktreeLocal(target.path);
  const removal = {
    root: repository.checkout.path,
    target,
    force,
    ...(managedLocal === undefined ? {} : { managedLocal }),
  };
  yield* requireRemovableWorktree(removal);
  return { pinned, reviewed, removal };
});

const destroyExactWorktree = Effect.fnUntraced(function* (
  root: AbsolutePath,
  input: DestroyWorktreeOptions,
  yes: boolean,
) {
  const registry = yield* RuntimeProviderRegistry;
  const volumes = input.volumes === true || input.purge === true;
  const options = { volumes, purgeSnapshots: input.purge === true, yes };
  const discovered = yield* findAppRoot();
  const teardown =
    discovered === root
      ? destroyApp(options)
      : Effect.gen(function* () {
          const plan = yield* registry.resolveAppliedPlan(root, undefined, "exact");
          if (plan !== undefined) return yield* destroyApp(options, yield* appliedStateTarget(plan));
          return yield* new AppWorktreeError({
            reason: "missing-landofile",
            path: root,
            message: "There is no app Landofile or applied plan owned by this exact worktree root.",
            remediation:
              "Restore the checkout's Landofile. Use Git directly for a checkout that is not a Lando app.",
          });
        });
  const { value, warnings, omitted } = yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const {
        value: exit,
        warnings,
        omitted,
      } = yield* captureCommandWarnings(Effect.exit(restore(teardown)));
      yield* republishCommandWarnings(warnings, { omitted });
      return { value: yield* exit, warnings, omitted };
    }),
  );
  if (input.removeGitWorktree === true) {
    // Ordinary destroy can succeed with skipped cleanup. Its warning is the only route withdrawal receipt.
    if (
      value.skipped?.length ||
      omitted > 0 ||
      warnings.some(({ code }) => code === "LANDO_ROUTES_NOT_WITHDRAWN") ||
      (yield* registry.resolveAppliedPlan(root, undefined, "exact")) !== undefined
    )
      return yield* new AppWorktreeError({
        reason: "teardown-incomplete",
        path: root,
        message: "Lando teardown could not verify all requested cleanup; the Git worktree was retained.",
        remediation: "Resolve the cleanup warnings and retry from another checkout.",
      });
  }
});

export const destroyAppWorktree = Effect.fn("AppWorktree.destroy")(function* <E, R>(
  input: DestroyWorktreeOptions,
  confirm?: (description: string) => Effect.Effect<void, E, R>,
) {
  const repository = yield* readWorktreeRepository();
  const target = yield* selectWorktree(repository, input.name);
  const { pinned, reviewed, removal } = yield* preflightDestroy(repository, target, input);
  const root = pinned.targetRoot;
  const consequences = [
    "remove the app's containers and routes",
    ...(input.volumes === true || input.purge === true ? ["delete its app-owned data volumes"] : []),
    ...(input.purge === true ? ["delete its snapshots and checkpoints"] : []),
    ...(input.removeGitWorktree === true
      ? [
          input.force === true
            ? "forcibly remove its Git checkout, discarding uncommitted files and allowing unmerged commits"
            : "remove its clean, merged Git checkout",
        ]
      : []),
  ];
  yield* confirm?.(`At ${target.path}: ${consequences.join("; ")}.`) ?? Effect.void;
  // Only --yes and library calls authorize skipping backup steps. The checkout question doesn't.
  const yes = confirm === undefined;

  return yield* withWorktreeRepository(repository, (current) =>
    withAppMutationLock(
      { kind: "user", id: target.path, root: target.path },
      Effect.gen(function* () {
        yield* verifyLinkedWorktree(current, target);
        if (removal !== undefined) yield* requireRemovableWorktree(removal);
        yield* verifyWorktreeIncarnation(target, current.commonDir, reviewed);
        if (removal !== undefined && !removal.force)
          yield* inWorktreeTarget(pinned, refuseWorktreeTeardownHooks(root));
        return yield* withRecoveryEvents(
          "worktree-destroy",
          Effect.gen(function* () {
            yield* inWorktreeTarget(pinned, destroyExactWorktree(root, input, yes));
            if (removal !== undefined) yield* gitRemoveWorktree({ ...removal, reviewed });
            return {
              path: target.path,
              removedGitWorktree: input.removeGitWorktree === true,
              volumes: input.volumes === true || input.purge === true,
              purge: input.purge === true,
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
