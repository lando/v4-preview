import { resolve } from "node:path";
import { gitCommonDir } from "@lando/git/repository";
import { type GitWorktree, gitWorktrees } from "@lando/git/worktrees";
import { discoveryCwd, withAppDiscovery } from "@lando/landofile/operation-discovery";
import { isPathWithin } from "@lando/paths";
import { AppWorktreeError } from "@lando/sdk/errors";
import type { AbsolutePath } from "@lando/sdk/schema";
import { ProcessRunner, RuntimeCwd } from "@lando/sdk/services";
import { withAdvisoryLockUsing } from "@lando/state-store/lock";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import {
  ProjectApprovalRootPin,
  pinProjectApprovalRoot,
  verifyPinnedRoot,
} from "../project-approval/authorize.ts";
import { canonicalMissingAppRoot } from "./app-mutation-lock.ts";
import { canonicalAppRoot } from "./app-root-identity.ts";

export const readWorktreeRepository = Effect.fnUntraced(function* () {
  const cwd = yield* canonicalAppRoot(yield* discoveryCwd());
  const runner = yield* ProcessRunner;
  const commonDir = yield* gitCommonDir(runner, cwd);
  if (commonDir === undefined)
    return yield* new AppWorktreeError({
      reason: "not-a-repository",
      path: cwd,
      message: "Could not locate this checkout's Git common directory.",
      remediation: "Run the command inside a local Git worktree with its repository available.",
    });
  const trees = yield* gitWorktrees(cwd);
  const checkout = trees
    .filter((tree) => !tree.prunable && isPathWithin(tree.path, cwd))
    .sort((a, b) => b.path.length - a.path.length)[0];
  if (checkout === undefined)
    return yield* new AppWorktreeError({
      reason: "not-a-worktree",
      path: cwd,
      message: "Git does not list the current directory in any worktree of this repository.",
      remediation: "Run the command inside one of the repository's checked-out worktrees.",
    });
  return { cwd, commonDir, checkout, trees };
});

export type WorktreeRepository = Effect.Success<ReturnType<typeof readWorktreeRepository>>;

export const withWorktreeRepository = Effect.fnUntraced(function* <A, E, R>(
  reviewed: WorktreeRepository,
  body: (repository: WorktreeRepository) => Effect.Effect<A, E, R>,
) {
  const access = yield* PrivateFileAccessService;
  return yield* withAdvisoryLockUsing(access, { resource: "the Git worktree repository", wait: "operation" })(
    resolve(reviewed.commonDir, "lando-worktrees"),
    "app-worktree",
    Effect.gen(function* () {
      const current = yield* readWorktreeRepository();
      if (current.commonDir !== reviewed.commonDir || current.checkout.path !== reviewed.checkout.path)
        return yield* new AppWorktreeError({
          reason: "repository-changed",
          path: reviewed.cwd,
          message: "The calling worktree or its repository changed.",
          remediation: "Check the worktree and run the command again.",
        });
      return yield* body(current);
    }),
  );
});

export const worktreePath = (repository: WorktreeRepository, path: string) =>
  canonicalMissingAppRoot(resolve(repository.cwd, path));

const unverifiedWorktree = (path: string, main = false) =>
  new AppWorktreeError({
    reason: main ? "main-checkout" : "worktree-changed",
    path,
    message: "The selected checkout is not a verified linked worktree of this repository.",
    remediation: "Choose a linked checkout and repair any moved or stale worktree registration first.",
  });

export const verifyLinkedWorktree = Effect.fnUntraced(function* (
  repository: WorktreeRepository,
  tree: GitWorktree,
) {
  const runner = yield* ProcessRunner;
  if (
    tree.main ||
    tree.prunable ||
    (yield* canonicalAppRoot(tree.path)) !== tree.path ||
    (yield* gitCommonDir(runner, tree.path)) !== repository.commonDir ||
    !(yield* gitWorktrees(tree.path)).some(
      ({ path, main, head, branch }) =>
        path === tree.path && !main && head === tree.head && branch === tree.branch,
    )
  )
    return yield* unverifiedWorktree(tree.path, tree.main);
});

export const inWorktree = <A, E, R>(path: string, body: Effect.Effect<A, E, R>) =>
  withAppDiscovery(path, body.pipe(Effect.provideService(RuntimeCwd, path)));

/** Capture the directory before checking its Git registration or reading its Landofile. */
export const pinWorktreeTarget = (sourceRoot: AbsolutePath, targetRoot: AbsolutePath) =>
  Effect.tryPromise({
    try: async () =>
      ({ sourceRoot, targetRoot, targetPin: await pinProjectApprovalRoot(targetRoot) }) as const,
    catch: () => unverifiedWorktree(targetRoot),
  });

export type WorktreeTarget = Effect.Success<ReturnType<typeof pinWorktreeTarget>>;

const rootItems = (file: AbsolutePath) => [{ kind: "project-root", file, path: [] }] as const;

export const inWorktreeTarget = Effect.fnUntraced(function* <A, E, R>(
  { sourceRoot, targetRoot, targetPin }: WorktreeTarget,
  body: Effect.Effect<A, E, R>,
) {
  yield* verifyPinnedRoot(yield* ProjectApprovalRootPin, sourceRoot, () => rootItems(sourceRoot));
  yield* verifyPinnedRoot(targetPin, targetRoot, () => rootItems(targetRoot));
  return yield* inWorktree(targetRoot, body.pipe(Effect.provideService(ProjectApprovalRootPin, targetPin)));
});
