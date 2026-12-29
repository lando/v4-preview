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

/** Git reuses both the branch and the admin path after remove/add. The directory's
 * mtime and ctime, unlike its birth time, also change on an ordinary index refresh. */
export const worktreeIncarnation = Effect.fnUntraced(function* (
  tree: GitWorktree,
  commonDir: string,
  fromRef?: string,
) {
  const { path, main, branch, head } = tree;
  const changed = worktreeProblem(path, {
    reason: "worktree-changed",
    message: "Cannot verify the original Git checkout and its registration.",
    remediation: "Inspect the linked checkout and its Git registration before retrying.",
  });
  const git = worktreeGit(yield* ProcessRunner, path);
  const admin = main ? commonDir : yield* linkedWorktreeGitDir(path, commonDir, git);
  if (admin === undefined || (yield* resolveWorktreeRef(git, path, "HEAD")) !== head) return yield* changed;
  const ref = yield* git.run(["symbolic-ref", "--quiet", "HEAD"]);
  if (
    branch === undefined ? ref.exitCode !== 1 : ref.exitCode !== 0 || ref.stdout !== `refs/heads/${branch}\n`
  )
    return yield* changed;
  const files = yield* Effect.tryPromise({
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
    catch: () => changed,
  });
  if (files === undefined) return yield* changed;
  return {
    path,
    branch,
    head,
    files,
    revision: fromRef === undefined ? undefined : yield* resolveWorktreeRef(git, path, fromRef),
  };
});
