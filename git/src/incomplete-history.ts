import { Effect } from "effect";
import { type Git, gitOutput } from "./inert-git.ts";
import { GitRepositoryError } from "./repository-error.ts";
import type { PinnedGit } from "./worktree-pin.ts";

export const isPartialClone = (repo: PinnedGit) =>
  [...repo.config].some(([key, value]) => /^remote\..+\.promisor$/su.test(key) && value !== "false");

export const isShallowRepository = (git: Git) =>
  gitOutput(git, ["rev-parse", "--is-shallow-repository"]).pipe(Effect.map((out) => out.trim() !== "false"));

/** Give a partial clone the same incomplete-history reason and remedy in every checkout operation. */
export const incompleteSource = (repo: PinnedGit, cause: GitRepositoryError) =>
  isPartialClone(repo) && cause.reason === "incomplete-history"
    ? new GitRepositoryError({
        reason: "incomplete-history",
        message: "The project is a partial clone, so it does not hold every file of its history.",
        remediation:
          "Run `git fetch --refetch --no-filter` in the project (Git 2.36 or later), or clone it again without a filter. Then retry.",
      })
    : cause;
