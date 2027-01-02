import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { ProcessRunner } from "@lando/sdk/services";
import { Effect } from "effect";
import {
  type GitWorktree,
  linkedWorktreeGitDir,
  resolveWorktreeRef,
  worktreeGit,
  worktreeProblem,
} from "./worktree-repository.ts";

const checkoutChanged = (path: string) =>
  worktreeProblem(path, {
    reason: "worktree-changed",
    message: "Cannot verify the original Git checkout and its registration.",
    remediation: "Inspect the linked checkout and its Git registration before retrying.",
  });

/** Git reuses both the branch and the admin path after remove/add. The directory's
 * mtime and ctime, unlike its birth time, also change on an ordinary index refresh. */
export const incarnationFiles = (tree: GitWorktree, admin: string) => {
  const { path, main } = tree;
  return Effect.tryPromise({
    try: async () => {
      const identity = [admin];
      for (const dir of [path, admin]) {
        const directory = await lstat(dir, { bigint: true });
        if (!directory.isDirectory() || directory.ino === 0n) return undefined;
        identity.push(String(directory.dev), String(directory.ino), String(directory.birthtimeNs));
      }
      if (main) return identity;
      for (const file of [join(path, ".git"), join(admin, "gitdir")]) {
        const stat = await lstat(file, { bigint: true });
        if (!stat.isFile() || stat.ino === 0n) return undefined;
        identity.push(String(stat.dev), String(stat.ino), String(stat.birthtimeNs), String(stat.ctimeNs));
      }
      return identity;
    },
    catch: () => checkoutChanged(path),
  });
};

export const worktreeIncarnation = Effect.fnUntraced(function* (
  tree: GitWorktree,
  commonDir: string,
  fromRef?: string,
  knownAdmin?: string,
) {
  const { path, main, branch, head } = tree;
  const changed = checkoutChanged(path);
  const git = worktreeGit(yield* ProcessRunner, path);
  const admin = knownAdmin ?? (main ? commonDir : yield* linkedWorktreeGitDir(path, commonDir, git));
  if (admin === undefined || (yield* resolveWorktreeRef(git, path, "HEAD")) !== head) return yield* changed;
  const ref = yield* git.run(["symbolic-ref", "--quiet", "HEAD"]);
  if (
    branch === undefined ? ref.exitCode !== 1 : ref.exitCode !== 0 || ref.stdout !== `refs/heads/${branch}\n`
  )
    return yield* changed;
  const files = yield* incarnationFiles(tree, admin);
  if (files === undefined) return yield* changed;
  return {
    path,
    branch,
    head,
    files,
    revision: fromRef === undefined ? undefined : yield* resolveWorktreeRef(git, path, fromRef),
  };
});

export type WorktreeIncarnation = Effect.Success<ReturnType<typeof worktreeIncarnation>>;

export const verifyWorktreeIncarnation = Effect.fnUntraced(function* (
  tree: GitWorktree,
  commonDir: string,
  reviewed: WorktreeIncarnation,
) {
  const current = yield* worktreeIncarnation(tree, commonDir);
  if (
    current.path !== reviewed.path ||
    current.branch !== reviewed.branch ||
    current.head !== reviewed.head ||
    current.files.length !== reviewed.files.length ||
    current.files.some((value, index) => value !== reviewed.files[index])
  )
    return yield* checkoutChanged(tree.path);
});

/** Verify a reviewed incarnation when the linked administration directory is already proven. */
export const verifyWorktreeIncarnationAt = Effect.fnUntraced(function* (
  tree: GitWorktree,
  reviewed: WorktreeIncarnation,
  admin: string,
) {
  if (tree.path !== reviewed.path || tree.branch !== reviewed.branch || tree.head !== reviewed.head)
    return yield* checkoutChanged(tree.path);
  const files = yield* incarnationFiles(tree, admin);
  if (
    files === undefined ||
    files.length !== reviewed.files.length ||
    files.some((value, index) => value !== reviewed.files[index])
  )
    return yield* checkoutChanged(tree.path);
});
