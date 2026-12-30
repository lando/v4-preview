import { GitRepositoryError } from "./repository-error.ts";
import type { PinnedGit } from "./worktree-pin.ts";

/** Give a partial clone the same incomplete-history reason and remedy in every checkout operation. */
export const incompleteSource = (repo: PinnedGit, cause: GitRepositoryError) => {
  const partial = [...repo.config].some(
    ([key, value]) => /^remote\..+\.promisor$/su.test(key) && value !== "false",
  );
  return partial && cause.reason === "incomplete-history"
    ? new GitRepositoryError({
        reason: "incomplete-history",
        message: "The project is a partial clone, so it does not hold every file of its history.",
        remediation:
          "Run `git fetch --refetch --no-filter` in the project (Git 2.36 or later), or clone it again without a filter. Then retry.",
      })
    : cause;
};
