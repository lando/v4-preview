import { recheckGitWorktreePin } from "@lando/git/worktree-pin";
import { Effect } from "effect";
import { hasWorkspaceFolderName } from "./folder.ts";
import { openWorkspaceTarget } from "./state.ts";

/**
 * The workspace that this installation created at exactly `root`, a physical path. Containers can write
 * everything in the folder, so only Lando's own record counts, and only while its checkout pin verifies.
 * Takes no lock. When the record can't be read the folder is an ordinary one, so that a damaged ledger
 * never gets in the way of a project.
 */
export const workspaceAtRoot = Effect.fnUntraced(
  function* (root: string) {
    // Every project that needs an approval asks, and reading the ledger costs more as its history grows.
    if (!hasWorkspaceFolderName(root)) return undefined;
    const state = yield* (yield* openWorkspaceTarget).get;
    const workspace = state?.workspaces.find(({ checkout }) => checkout?.root === root);
    if (workspace?.checkout === undefined) return undefined;
    yield* recheckGitWorktreePin(workspace.checkout);
    return workspace;
  },
  Effect.orElseSucceed(() => undefined),
);
