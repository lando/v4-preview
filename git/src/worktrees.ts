import { ProcessRunner } from "@lando/sdk/services";
import { Effect } from "effect";
import { removalFolderFor } from "./placement.ts";
import {
  linkedWorktreeGitDir,
  worktreeGit,
  worktreeProblem,
  worktreeRepository,
} from "./worktree-repository.ts";

export { type WorktreePreflight, gitAddWorktree } from "./worktree-create.ts";
export { requireWorktreeDestinationPath } from "./worktree-destination.ts";
export { gitHeadInfo } from "./worktree-head.ts";
export { verifyWorktreeIncarnation, worktreeIncarnation } from "./worktree-incarnation.ts";
export {
  type ManagedWorktreeLocalProof,
  managedLocalReceipt,
  readWorktreeLocalForRemoval,
} from "./worktree-removal-files.ts";
export { gitRemoveWorktree, recoverWorktreeRemoval, requireRemovableWorktree } from "./worktree-remove.ts";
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

/** The hidden folder a stranded checkout occupies after an interrupted removal. */
export const worktreeRemovalFolder = (path: string, checkouts: readonly string[], commonDir: string) =>
  removalFolderFor(path, checkouts, commonDir);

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
