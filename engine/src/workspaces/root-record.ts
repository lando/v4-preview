import { lstat } from "node:fs/promises";
import { pinIdentity, recheckGitWorktreePin } from "@lando/git/worktree-pin";
import type { WorkspaceClaim } from "@lando/sdk/schema";
import type { StateStore } from "@lando/sdk/services";
import { Effect } from "effect";
import { hasWorkspaceFolderName } from "./folder.ts";
import { openWorkspaceTarget } from "./state.ts";

const recordedAt = Effect.fnUntraced(function* (root: string) {
  // Every plan of every project asks, and reading the ledger costs more as its history grows.
  if (!hasWorkspaceFolderName(root)) return undefined;
  const state = yield* (yield* openWorkspaceTarget).get;
  return state?.workspaces.find(({ checkout }) => checkout?.root === root);
});

/**
 * The workspace that this installation created at exactly `root`, a physical path. Containers can write
 * everything in the folder, so only Lando's own record counts, and only while its checkout pin verifies.
 * Takes no lock. When the record can't be read the folder is an ordinary one, so that a damaged ledger
 * never gets in the way of a project.
 */
export const workspaceAtRoot = Effect.fnUntraced(
  function* (root: string) {
    const workspace = yield* recordedAt(root);
    if (workspace?.checkout === undefined) return undefined;
    yield* recheckGitWorktreePin(workspace.checkout);
    return workspace;
  },
  Effect.orElseSucceed(() => undefined),
);

/** What holds back every app plan of a workspace's folder. */
export type WorkspaceRestrictions = Pick<WorkspaceClaim, "limits">;

/**
 * The restrictions for the folder at `root`, a physical path, or undefined when it is no workspace.
 * Unlike `workspaceAtRoot` this grants nothing, so it asks for less: a container can damage `.git`,
 * which must not lift a restriction, but it cannot replace the folder that is mounted into it.
 */
export const workspaceRestrictionsAt = Effect.fnUntraced(
  function* (root: string): Effect.fn.Return<WorkspaceRestrictions | undefined, unknown, StateStore> {
    const workspace = yield* recordedAt(root);
    if (workspace?.checkout === undefined) return undefined;
    const { rootIdentity } = workspace.checkout;
    const current = pinIdentity(yield* Effect.tryPromise(() => lstat(root, { bigint: true })));
    if (current.inode !== rootIdentity.inode || current.birthtime !== rootIdentity.birthtime)
      return undefined;
    const { limits } = workspace.claim;
    return limits === undefined ? {} : { limits };
  },
  Effect.orElseSucceed(() => undefined),
);
