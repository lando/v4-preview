import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isErrnoCode } from "@lando/sdk/errors";
import { Effect } from "effect";
import { underPath, type worktreeGit, worktreeProblem } from "./worktree-repository.ts";

export const requireNoWorktreeSubmodules = Effect.fnUntraced(function* (
  worktree: { readonly path: string; readonly gitDir: string; readonly git: ReturnType<typeof worktreeGit> },
  index: string,
) {
  const { path, gitDir, git } = worktree;
  const inspectError = worktreeProblem(path, {
    reason: "submodule-inspection",
    message: "The worktree's submodule state could not be verified.",
    remediation: "Inspect the checkout and its Git administration directory before retrying.",
  });
  const submodule = worktreeProblem(path, {
    reason: "submodule",
    message:
      "Git requires force to remove a worktree with a populated submodule or retained submodule metadata.",
    remediation: "Preserve submodule files and commits before retrying, or pass --force to remove them.",
  });
  // Git rejects even an empty per-worktree modules directory. The main checkout's directory does not count.
  const hasMetadata = yield* Effect.tryPromise({
    try: () =>
      stat(join(gitDir, "modules"))
        .then((info) => info.isDirectory())
        .catch((cause: unknown) => {
          if (isErrnoCode(cause, "ENOENT")) return false;
          throw cause;
        }),
    catch: () => inspectError,
  });
  if (hasMetadata) return yield* submodule;

  // An embedded repository may populate a gitlink without creating the modules directory.
  for (const entry of index.split("\0")) {
    if (!entry.startsWith(" 160000 ", 1)) continue;
    const tab = entry.indexOf("\t");
    const name = entry.slice(tab + 1);
    const modulePath = resolve(path, name);
    if (tab < 0 || name.includes("\uFFFD") || !underPath(path, modulePath)) return yield* inspectError;
    const resolved = yield* git.run(["rev-parse", "--resolve-git-dir", join(modulePath, ".git")]);
    if (resolved.exitCode === 0) return yield* submodule;
  }
});
