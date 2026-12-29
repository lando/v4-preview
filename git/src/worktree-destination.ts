import { lstat, readdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import { isErrnoCode } from "@lando/sdk/errors";
import { Effect } from "effect";
import {
  samePath,
  underPath,
  worktreeGit,
  worktreeProblem,
  type worktreeRepository,
} from "./worktree-repository.ts";

export const requireWorktreeDestinationPath = Effect.fnUntraced(function* (path: string, commonDir: string) {
  if (
    !isAbsolute(path) ||
    path !== resolve(path) ||
    /[\0\uFFFD]/u.test(path) ||
    path.split(sep).some((part) => part.toLowerCase() === ".git") ||
    samePath(commonDir, path) ||
    underPath(commonDir, path)
  )
    return yield* worktreeProblem(path, {
      reason: "invalid-destination",
      message: "The worktree destination must be an absolute path outside Git administration directories.",
      remediation: "Choose a worktree path outside .git and the repository's Git common directory.",
    });
});

export const requireWorktreeDestination = Effect.fnUntraced(function* (
  path: string,
  repository: Effect.Success<ReturnType<typeof worktreeRepository>>,
) {
  yield* requireWorktreeDestinationPath(path, repository.commonDir);
  const rejected = (message: string) =>
    worktreeProblem(path, {
      reason: "invalid-destination",
      message,
      remediation: "Choose a new or empty directory outside Git administration directories.",
    });
  if (repository.records.some((record) => samePath(record.path, path) || underPath(path, record.path)))
    return yield* rejected("The destination matches or contains an existing Git worktree record.");

  const ancestor = yield* Effect.tryPromise({
    try: async () => {
      let current = path;
      while (true) {
        const stat = await lstat(current).catch((cause: unknown) => {
          if (isErrnoCode(cause, "ENOENT")) return undefined;
          throw cause;
        });
        if (stat !== undefined) {
          if (!stat.isDirectory() || !samePath(current, await realpath(current))) return undefined;
          if (current === path && (await readdir(current)).length !== 0) return undefined;
          return current;
        }
        const parent = dirname(current);
        if (parent === current) return undefined;
        current = parent;
      }
    },
    catch: () => rejected("The worktree destination could not be inspected."),
  });
  if (ancestor === undefined)
    return yield* rejected("The worktree destination is nonempty, not a directory, or uses a symlink.");
  const insideAdmin = yield* worktreeGit(repository.runner, ancestor).run([
    "rev-parse",
    "--is-inside-git-dir",
  ]);
  if (insideAdmin.exitCode === 0 && insideAdmin.stdout.trim() === "true")
    return yield* rejected("The worktree destination lies inside a Git administration directory.");
});
