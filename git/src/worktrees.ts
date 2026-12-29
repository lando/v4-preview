import { resolve } from "node:path";
import { ProcessRunner } from "@lando/sdk/services";
import { Effect } from "effect";
import { isLiteralGitRef } from "./ref.ts";
import { requireWorktreeDestination } from "./worktree-destination.ts";
import { inspectCheckoutFilters } from "./worktree-filters.ts";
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
  resolveWorktreeRef,
  underPath,
  worktreeGit,
  worktreeProblem,
  worktreeRepository,
} from "./worktree-repository.ts";
import { requireNoWorktreeSubmodules } from "./worktree-submodules.ts";

export { requireWorktreeDestinationPath } from "./worktree-destination.ts";
export { gitHeadInfo } from "./worktree-head.ts";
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

type CheckoutEntry = "file" | "directory";
export type WorktreePreflight<E> = {
  readonly paths: readonly string[];
  readonly check: (tracked: ReadonlyMap<string, CheckoutEntry>) => E | undefined;
};

export const gitAddWorktree = Effect.fnUntraced(function* <E = never>(input: {
  readonly root: string;
  readonly path: string;
  readonly branch: string;
  readonly fromRef?: string;
  readonly preflight?: WorktreePreflight<E>;
}) {
  const { root, path, branch, fromRef, preflight } = input;
  const repository = yield* worktreeRepository(root);
  const { git, runner, commonDir } = repository;
  const invalidBranch = worktreeProblem(path, {
    reason: "invalid-branch",
    message: "The worktree branch must be a valid, unambiguous local branch name.",
    remediation: "Choose a literal local branch name that does not also name a tag or other ref.",
  });
  if (!isLiteralGitRef(branch)) return yield* invalidBranch;
  const checkedBranch = yield* git.run(["check-ref-format", "--branch", branch]);
  if (checkedBranch.exitCode !== 0 || removeNewline(checkedBranch.stdout) !== branch)
    return yield* invalidBranch;

  const fullBranch = `refs/heads/${branch}`;
  const exists = yield* git.run(["show-ref", "--verify", "--quiet", "--", fullBranch]);
  if (exists.exitCode !== 0 && exists.exitCode !== 1) return yield* invalidBranch;
  const head = yield* resolveWorktreeRef(git, path, fromRef ?? (exists.exitCode === 0 ? fullBranch : "HEAD"));
  let args: readonly string[] = ["-b", branch, "--no-track", "--", path, head];
  if (exists.exitCode === 0) {
    const resolved = yield* git.run([
      "rev-parse",
      "--symbolic-full-name",
      "--verify",
      "--end-of-options",
      branch,
    ]);
    if (resolved.exitCode !== 0 || resolved.stderr !== "" || removeNewline(resolved.stdout) !== fullBranch)
      return yield* invalidBranch;
    if (fromRef !== undefined) {
      const existing = removeNewline(
        yield* git.checked(["rev-parse", "--verify", "--end-of-options", `${fullBranch}^{commit}`]),
      );
      if (existing !== head)
        return yield* worktreeProblem(path, {
          reason: "branch-conflict",
          message: "The existing branch does not point to the requested starting ref.",
          remediation: "Choose a new branch name or omit --from-ref to use the existing branch.",
        });
    }
    args = ["--", path, branch];
  }
  if (preflight !== undefined) {
    const files = yield* git.checked(["ls-tree", "--full-tree", "-z", head, "--", ...preflight.paths]);
    const tracked = new Map<string, CheckoutEntry>();
    for (const entry of files.split("\0")) {
      if (entry === "") continue;
      const tab = entry.indexOf("\t");
      tracked.set(entry.slice(tab + 1), entry.slice(0, tab).includes(" blob ") ? "file" : "directory");
    }
    const problem = preflight.check(tracked);
    if (problem !== undefined) return yield* Effect.fail(problem);
  }
  yield* requireWorktreeDestination(path, repository);
  yield* git.checked(["worktree", "add", "--quiet", "--no-checkout", ...args]);
  const target = worktreeGit(runner, path);
  if ((yield* linkedWorktreeGitDir(path, commonDir, target)) === undefined)
    return yield* changedWorktree(path);
  const actualHead = removeNewline(yield* target.checked(["rev-parse", "--verify", "HEAD^{commit}"]));
  const actualBranch = removeNewline(yield* target.checked(["symbolic-ref", "HEAD"]));
  if (actualBranch !== fullBranch || actualHead !== head) return yield* changedWorktree(path);
  // Read attributes and filter definitions in the new worktree's own config context.
  // Unlike a reset, read-tree refuses unrelated files at checkout paths and changes no refs.
  const filters = yield* target.inertFilters;
  yield* target.checked(["read-tree", "-m", "-u", actualHead], filters);
  const checkoutFilters = yield* inspectCheckoutFilters(target, filters);
  return {
    path: resolve(path),
    head: actualHead,
    branch,
    main: false,
    ...(checkoutFilters === undefined ? {} : { checkoutFilters }),
  } satisfies GitWorktree;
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
