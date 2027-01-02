import { lstat } from "node:fs/promises";
import { dirname } from "node:path";
import { pinIdentity, recheckGitWorktreePin } from "@lando/git/worktree-pin";
import type { WorkspaceClaim } from "@lando/sdk/schema";
import { Effect } from "effect";
import { effectiveLimits } from "./capacity.ts";
import { hasWorkspaceFolderName } from "./folder.ts";
import { openWorkspaceTarget } from "./state.ts";

const recordedAt = Effect.fnUntraced(function* (folders: readonly string[]) {
  // Every plan of every project asks, and reading the ledger costs more as its history grows.
  const candidates = folders.filter(hasWorkspaceFolderName);
  if (candidates.length === 0) return undefined;
  const state = yield* (yield* openWorkspaceTarget).get;
  for (const folder of candidates) {
    const workspace = state?.workspaces.find(({ checkout }) => checkout?.root === folder);
    if (workspace?.checkout !== undefined) return { ...workspace, checkout: workspace.checkout };
  }
  return undefined;
});

/**
 * The workspace that this installation created at exactly `root`, a physical path. Containers can write
 * everything in the folder, so only Lando's own record counts, and only while its checkout pin verifies.
 * Takes no lock. This grants access, so a record that can't be read is the same as none.
 */
export const workspaceAtRoot = Effect.fnUntraced(
  function* (root: string) {
    const workspace = yield* recordedAt([root]);
    if (workspace === undefined) return undefined;
    yield* recheckGitWorktreePin(workspace.checkout);
    return workspace;
  },
  Effect.orElseSucceed(() => undefined),
);

/** `folder`, an absolute path, and every folder above it, nearest first. */
const upward = (folder: string): readonly string[] => {
  const parent = dirname(folder);
  return parent === folder ? [folder] : [folder, ...upward(parent)];
};

/**
 * The workspace whose folder is `root`, a physical path, or holds it. Unlike `workspaceAtRoot` this only
 * ever holds something back, so it asks for less: a container can damage `.git` or add an app below the
 * folder, and neither may lift a restriction, but it can't replace the folder that is mounted into it.
 * Every folder above `root` counts, because a container can also give one of its own a workspace's name.
 * Fails when one of them has such a name and the record can't be read: nobody knows then what it is.
 */
export const workspaceAround = Effect.fnUntraced(function* (root: string) {
  const workspace = yield* recordedAt(upward(root));
  if (workspace === undefined) return undefined;
  const { root: folder, rootIdentity } = workspace.checkout;
  const replaced = yield* Effect.tryPromise(() => lstat(folder, { bigint: true })).pipe(
    Effect.map(pinIdentity),
    Effect.map(
      ({ inode, birthtime }) => inode !== rootIdentity.inode || birthtime !== rootIdentity.birthtime,
    ),
    Effect.orElseSucceed(() => false),
  );
  return replaced ? undefined : workspace;
});

/** What holds back every plan of an app in a workspace. */
export type WorkspaceRestrictions = Pick<WorkspaceClaim, "limits">;

/** The restrictions for an app at `root`, a physical path, or undefined when it is in no workspace. */
export const workspaceRestrictionsAt = (root: string) =>
  workspaceAround(root).pipe(
    Effect.map((workspace): WorkspaceRestrictions | undefined => {
      if (workspace === undefined) return undefined;
      const limits = effectiveLimits(workspace.claim);
      return limits === undefined ? {} : { limits };
    }),
  );
