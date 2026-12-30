import { constants } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { type Git, gitFs, optionalStat } from "./inert-git.ts";
import { isLiteralGitRef } from "./ref.ts";
import type { PinnedGit } from "./worktree-pin.ts";
import {
  type GitWorktree,
  isObjectId,
  removeNewline,
  resolveWorktreeRef,
  worktreeProblem,
} from "./worktree-repository.ts";

const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

const readSmallText = (path: string) =>
  gitFs(async () => {
    const info = await optionalStat(path);
    if (info?.isFile() !== true) return undefined;
    const handle = await open(path, openFlags);
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || opened.ino !== info.ino || opened.dev !== info.dev) return undefined;
      const buffer = Buffer.alloc(1024);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return buffer
        .subarray(0, bytesRead)
        .toString("utf8")
        .replace(/[\r\n]+$/u, "");
    } finally {
      await handle.close();
    }
  }, "Could not inspect another worktree's Git operation.");

const worktreeAdminDirs = Effect.fnUntraced(function* (commonDir: string) {
  const directories = [commonDir];
  const worktrees = join(commonDir, "worktrees");
  const info = yield* gitFs(
    () => optionalStat(worktrees),
    "Could not inspect the repository's worktree records.",
  );
  if (info === undefined || !info.isDirectory() || info.isSymbolicLink()) return directories;
  const entries = yield* gitFs(
    () => readdir(worktrees, { withFileTypes: true }),
    "Could not inspect the repository's worktree records.",
  );
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const path = join(worktrees, entry.name);
    const stat = yield* gitFs(
      () => optionalStat(path),
      "Could not inspect the repository's worktree records.",
    );
    if (stat?.isDirectory() === true && !stat.isSymbolicLink()) directories.push(path);
  }
  return directories;
});

const branchInProgress = Effect.fnUntraced(function* (commonDir: string, branch: string, fullBranch: string) {
  for (const admin of yield* worktreeAdminDirs(commonDir)) {
    for (const name of ["rebase-merge/head-name", "rebase-apply/head-name", "BISECT_START"]) {
      const value = yield* readSmallText(join(admin, ...name.split("/"))).pipe(
        Effect.catch(() => Effect.succeed(undefined)),
      );
      if (value === fullBranch || value === branch) return true;
    }
  }
  return false;
});

const branchInUse = (path: string, branch: string) =>
  worktreeProblem(path, {
    reason: "branch-in-use",
    message: `The branch ${JSON.stringify(branch)} is already checked out or being rewritten in another worktree.`,
    remediation: "Choose a different branch name or finish the other worktree's operation first.",
  });

export const requireBranchAvailable = Effect.fnUntraced(function* (
  commonDir: string,
  records: readonly GitWorktree[],
  path: string,
  branch: string,
) {
  if (
    records.some((record) => record.branch === branch) ||
    (yield* branchInProgress(commonDir, branch, `refs/heads/${branch}`))
  )
    return yield* branchInUse(path, branch);
});

const readCommitId = (git: Git, revision: string) =>
  git.run(["rev-parse", "--verify", "--end-of-options", `${revision}^{commit}`]).pipe(
    Effect.map((result) => {
      const commit = removeNewline(result.stdout);
      return result.exitCode === 0 && result.stderr === "" && isObjectId(commit) ? commit : undefined;
    }),
  );

export const resolveWorktreeBranch = Effect.fnUntraced(function* (
  repo: PinnedGit,
  repository: { readonly commonDir: string; readonly records: readonly GitWorktree[] },
  path: string,
  branch: string,
  fromRef: string | undefined,
) {
  const { records } = repository;
  const commonDir = repo.pin.commonDir;
  const invalidBranch = worktreeProblem(path, {
    reason: "invalid-branch",
    message: "The worktree branch must be a valid, unambiguous local branch name.",
    remediation: "Choose a literal local branch name that does not also name a tag or other ref.",
  });
  if (!isLiteralGitRef(branch)) return yield* invalidBranch;
  const checkedBranch = yield* repo.refs.run(["check-ref-format", "--branch", branch]);
  if (checkedBranch.exitCode !== 0 || removeNewline(checkedBranch.stdout) !== branch)
    return yield* invalidBranch;

  const fullBranch = `refs/heads/${branch}`;
  const exists = yield* repo.refs.run(["show-ref", "--verify", "--quiet", "--", fullBranch]);
  if (exists.exitCode !== 0 && exists.exitCode !== 1) return yield* invalidBranch;
  const branchExists = exists.exitCode === 0;
  const head = yield* resolveWorktreeRef(repo.refs, path, fromRef ?? (branchExists ? fullBranch : "HEAD"));
  if (branchExists) {
    const resolved = yield* repo.refs.run([
      "rev-parse",
      "--symbolic-full-name",
      "--verify",
      "--end-of-options",
      branch,
    ]);
    if (resolved.exitCode !== 0 || resolved.stderr !== "" || removeNewline(resolved.stdout) !== fullBranch)
      return yield* invalidBranch;
    if (fromRef !== undefined) {
      const existing = yield* readCommitId(repo.refs, fullBranch);
      if (existing === undefined)
        return yield* worktreeProblem(path, {
          reason: "invalid-branch",
          message: "The existing worktree branch does not resolve to a commit.",
          remediation: "Repair or delete the branch, or choose another branch name and retry.",
        });
      if (existing !== head)
        return yield* worktreeProblem(path, {
          reason: "branch-conflict",
          message: "The existing branch does not point to the requested starting ref.",
          remediation: "Choose a new branch name or omit --from-ref to use the existing branch.",
        });
    }
  }
  yield* requireBranchAvailable(commonDir, records, path, branch);
  return { head, branchExists };
});
