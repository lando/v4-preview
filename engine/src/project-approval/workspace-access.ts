import { recheckGitWorktreePin } from "@lando/git/worktree-pin";
import type { PendingApproval } from "@lando/landofile/approval-text";
import { StateStore, type StateStoreShape } from "@lando/sdk/services";
import { Effect } from "effect";
import { workspaceAtRoot } from "../workspaces/root-record.ts";
import type { ApprovalGrant } from "./authorize.ts";
import { PendingProjectApprovals, makeHostApprovalStore } from "./store.ts";

/** Whether a workspace may use what its project has approved. Nothing that runs on the host may be here. */
const reusable: Readonly<Record<PendingApproval["kind"], boolean>> = {
  "bind-mount": true,
  "secret-file": true,
  "env-file": true,
  environment: true,
  "secret-reference": true,
  "build-context": true,
  "container-security": true,
  "agent-forwarding": true,
  "readiness-command": false,
  "event-command": false,
  "tooling-command": false,
  "tooling-var": false,
  script: false,
  typescript: false,
  "git-credentials": false,
};

const isReusable = ({ items }: ApprovalGrant) => items.every(({ kind }) => reusable[kind]);
const accessKey = ({ scope, digest }: { readonly scope: string; readonly digest: string }) =>
  `${digest} ${scope}`;

/** What a workspace records of the access that its project has when the workspace is created. */
export const reusableAccess = (grants: readonly ApprovalGrant[]) => [
  ...new Map(
    grants
      .filter(isReusable)
      .flatMap(({ scope, digests }) => digests.map((digest) => ({ scope, digest })))
      .map((access) => [accessKey(access), access] as const),
  ).values(),
];

/**
 * Those among `missing` that a workspace can't use through its project. It can use what the project had
 * when the workspace was created, for as long as the project keeps its approval. Nothing is saved for the
 * workspace, so revoking in the project ends it.
 */
export const withoutProjectAccess = Effect.fnUntraced(function* (
  stateStore: StateStoreShape,
  canonicalRoot: string,
  missing: readonly ApprovalGrant[],
) {
  // A review of the folder itself saves its own answers.
  if (!missing.some(isReusable) || (yield* PendingProjectApprovals)?.replaces === canonicalRoot)
    return missing;
  const workspace = yield* workspaceAtRoot(canonicalRoot).pipe(Effect.provideService(StateStore, stateStore));
  if (workspace?.projectAccess === undefined) return missing;
  const project = yield* recheckGitWorktreePin(workspace.repository).pipe(
    Effect.orElseSucceed(() => undefined),
  );
  if (project === undefined) return missing;
  const store = yield* makeHostApprovalStore(stateStore);
  const recorded = new Set(workspace.projectAccess.map(accessKey));
  const parts = missing.flatMap((grant) =>
    grant.digests.map((digest) => ({ scope: grant.scope, digests: [digest] as const, grant })),
  );
  const needed = yield* store.missing(canonicalRoot, parts);
  const unapproved = new Set(yield* store.missing(project.root, needed));
  const refused = new Set(
    needed
      .filter(
        (part) =>
          !isReusable(part.grant) ||
          !recorded.has(accessKey({ scope: part.scope, digest: part.digests[0] })) ||
          unapproved.has(part),
      )
      .map(({ grant }) => grant),
  );
  return missing.filter((grant) => refused.has(grant));
});
