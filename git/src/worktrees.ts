import { ProcessRunner } from "@lando/sdk/services";
import { Effect } from "effect";
import { type WorktreeIncarnation, verifyWorktreeIncarnation } from "./worktree-incarnation.ts";
import {
  type ManagedWorktreeLocalProof,
  requireRemovableFiles,
  withTemporaryLocalRemoval,
  worktreeFilesDirty,
} from "./worktree-removal-files.ts";
import {
  type GitWorktree,
  isObjectId,
  linkedWorktreeGitDir,
  removeNewline,
  underPath,
  worktreeGit,
  worktreeProblem,
  worktreeRepository,
} from "./worktree-repository.ts";
import { requireNoWorktreeSubmodules } from "./worktree-submodules.ts";

export { requireWorktreeDestinationPath } from "./worktree-destination.ts";
export { gitHeadInfo } from "./worktree-head.ts";
export { gitAddWorktree } from "./worktree-create.ts";
export { type WorktreePreflight } from "./worktree-create.ts";
export { verifyWorktreeIncarnation, worktreeIncarnation } from "./worktree-incarnation.ts";
export { type ManagedWorktreeLocalProof, readWorktreeLocalForRemoval } from "./worktree-removal-files.ts";
export type { GitWorktree } from "./worktree-repository.ts";

export const gitWorktrees = Effect.fnUntraced(function* (root: string) {
  const { records, runner, commonDir } = yield* worktreeRepository(root);
  return yield* Effect.forEach(records, (record) =>
    record.main || record.prunable
      ? Effect.succeed(record)
      : linkedWorktreeGitDir(record.path, commonDir, worktreeGit(runner, record.path)).pipe(
          Effect.map((gitDir) => (gitDir === undefined ? { ...record, prunable: true } : record)),
        ),
  );
});

export const gitLocalIgnored = Effect.fnUntraced(function* (root: string) {
  const runner = yield* ProcessRunner;
  const git = worktreeGit(runner, root);
  const result = yield* git.run(["check-ignore", "--quiet", "--", ".lando.local.yml"]);
  if (result.exitCode !== 0 && result.exitCode !== 1)
    return yield* worktreeProblem(root, {
      reason: "ignore-check-failed",
      message: "Git could not determine whether .lando.local.yml is ignored.",
      remediation: "Check Git ignore configuration and retry.",
    });
  return result.exitCode === 0;
});

const removalStatusArgs = [
  "status",
  "--porcelain=v1",
  "-z",
  "--untracked-files=all",
  "--ignore-submodules=none",
  "--ignored=traditional",
];

type RemoveWorktree = {
  readonly root: string;
  readonly target: GitWorktree;
  readonly force: boolean;
  /** The caller verified this exact snapshot's worktree ownership marker and body digest. */
  readonly managedLocal?: ManagedWorktreeLocalProof;
};

const changedWorktree = (path: string) =>
  worktreeProblem(path, {
    reason: "changed",
    message: "The selected path is not the same linked Git worktree.",
    remediation: "List worktrees again and inspect the selected checkout before retrying.",
  });

const removable = Effect.fnUntraced(function* ({ root, target, force, managedLocal }: RemoveWorktree) {
  const path = target.path;
  const { git, runner, commonDir, records } = yield* worktreeRepository(root);
  const actual = records.find((record) => record.path === path);
  if (actual?.main || target.main)
    return yield* worktreeProblem(path, {
      reason: "main-checkout",
      message: "The repository's main checkout cannot be removed as a worktree.",
      remediation: "Select a linked worktree instead.",
    });
  if (actual?.locked)
    return yield* worktreeProblem(path, {
      reason: "locked",
      message: "Git has locked this worktree against removal.",
      remediation: "Inspect why the worktree is locked and explicitly unlock it with Git before retrying.",
    });
  if (actual?.prunable)
    return yield* worktreeProblem(path, {
      reason: "stale-worktree",
      message: "The selected worktree's Git record is stale.",
      remediation: "Inspect the checkout and repair or prune the Git worktree record before retrying.",
    });
  if (actual === undefined || actual.head !== target.head || actual.branch !== target.branch)
    return yield* changedWorktree(path);
  const checkout = worktreeGit(runner, path);
  const gitDir = yield* linkedWorktreeGitDir(path, commonDir, checkout);
  if (gitDir === undefined) return yield* changedWorktree(path);
  if (records.some((record) => underPath(path, record.path)))
    return yield* worktreeProblem(path, {
      reason: "nested-worktree",
      message: "This checkout contains another registered Git worktree.",
      remediation: "Move or remove the nested worktree before retrying.",
    });
  if (force) return { checkout, commonDir, gitDir, path, runner, filters: [], verifyLocal: undefined };

  const filters = yield* checkout.inertFilters;
  const files = yield* checkout.checked(["ls-files", "-v", "--stage", "-z"]);
  yield* requireNoWorktreeSubmodules({ path, gitDir, git: checkout }, files);
  if (/(?:^|\0)[a-zS] /u.test(files))
    return yield* worktreeProblem(path, {
      reason: "dirty",
      message: "The worktree has changes or index entries that hide changes.",
      remediation: "Preserve or review the changes before retrying, or pass --force to discard them.",
    });
  // The common directory's HEAD belongs to the main checkout, even if the
  // caller is a different linked worktree or the main checkout is detached.
  const mainHead = removeNewline(
    yield* git.checked(["--git-dir", commonDir, "rev-parse", "--verify", "HEAD^{commit}"]),
  );
  if (!isObjectId(mainHead)) return yield* changedWorktree(path);
  const ancestor = yield* git.run(["merge-base", "--is-ancestor", actual.head, mainHead]);
  if (ancestor.exitCode !== 0)
    return yield* worktreeProblem(path, {
      reason: "unmerged",
      message: "The worktree's HEAD is not known to be merged into the main checkout's HEAD.",
      remediation: "Merge or preserve its commits before retrying, or pass --force to remove its checkout.",
    });
  const status = yield* checkout.checked(removalStatusArgs, filters);
  const verifyLocal = yield* requireRemovableFiles(path, status, managedLocal);
  return { checkout, commonDir, gitDir, path, runner, filters, verifyLocal };
});

export const requireRemovableWorktree = (input: RemoveWorktree) => removable(input).pipe(Effect.asVoid);

export const gitRemoveWorktree = Effect.fnUntraced(function* (
  input: RemoveWorktree & { readonly reviewed: WorktreeIncarnation },
) {
  const { checkout, commonDir, gitDir, path, runner, filters, verifyLocal } = yield* removable(input);
  const verify = verifyWorktreeIncarnation(input.target, commonDir, input.reviewed).pipe(
    Effect.provideService(ProcessRunner, runner),
  );
  const checkedRemove = Effect.gen(function* () {
    if (!input.force && (yield* checkout.checked(removalStatusArgs, filters)) !== "")
      return yield* worktreeFilesDirty(path);
    yield* verify;
    // Never repeat --force: Git then overrides worktree locks.
    yield* worktreeGit(runner, commonDir).checked(
      ["--git-dir", commonDir, "worktree", "remove", ...(input.force ? ["--force"] : []), "--", path],
      filters,
    );
  });
  if (verifyLocal === undefined) return yield* checkedRemove;
  yield* verify;
  const sameCheckout = Effect.gen(function* () {
    yield* verify;
    const { records } = yield* worktreeRepository(input.root);
    const actual = records.find((record) => record.path === path);
    return actual?.head === input.target.head && actual.branch === input.target.branch;
  });
  yield* withTemporaryLocalRemoval({ path, gitDir, verify: verifyLocal, sameCheckout }, checkedRemove);
});
