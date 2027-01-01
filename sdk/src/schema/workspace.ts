import { DateTime, Option, Schema } from "effect";
import { HostAliasName } from "./hostname.ts";
import { WorkspaceClaim, WorkspacePlacement, identifier, machine } from "./workspace-placement.ts";

export { WorkspaceClaim, WorkspaceHeadroom, WorkspacePlacement } from "./workspace-placement.ts";

// ==== Workspace observations
// The client can report a pending request before it hears from a target.

const timestamp = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/u),
  Schema.makeFilter((value) => Option.isSome(DateTime.make(value)), {
    expected: "an ISO 8601 timestamp",
    toJsonSchema: () => ({ format: "date-time" }),
  }),
);
// Spell out case folding because JSON Schema carries the pattern, not RegExp flags.
const workspaceId = Schema.String.check(
  Schema.isPattern(
    /^(?!(?:[Cc][Oo][Nn]|[Pp][Rr][Nn]|[Aa][Uu][Xx]|[Nn][Uu][Ll]|[Cc][Oo][Mm][1-9]|[Ll][Pp][Tt][1-9])$)[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u,
  ),
).annotate({ description: "Stable, portable workspace identifier; Windows device names are reserved." });
const commitOid = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u));
const request = {
  requestId: identifier.annotate({ description: "Identifier used to resume the same frozen request." }),
  method: Schema.Literals(["create", "start", "stop", "remove"]).annotate({
    description: "Lifecycle operation requested by the client.",
  }),
};
const uses = Schema.Struct({
  run: Schema.optionalKey(Schema.Natural),
  exec: Schema.optionalKey(Schema.Natural),
  attach: Schema.optionalKey(Schema.Natural),
  fetch: Schema.optionalKey(Schema.Natural),
  preview: Schema.optionalKey(Schema.Natural),
}).annotate({ description: "Number of live uses by kind." });

export const WorkspaceInfo = Schema.Struct({
  workspaceId,
  name: identifier.annotate({ description: "Workspace name within the client project." }),
  project: identifier.annotate({ description: "Project identifier for the client clone." }),
  machine,
  state: Schema.Literals([
    "pending",
    "creating",
    "starting",
    "running",
    "stopping",
    "stopped",
    "removing",
    "partial",
  ]).annotate({ description: "Last reported lifecycle state, or pending before the target first answers." }),
  reason: Schema.optionalKey(Schema.String).annotate({ description: "Explanation of the reported state." }),
  trust: Schema.optionalKey(
    Schema.Literals(["none-required", "inherited", "workspace-approved", "approval-required"]),
  ).annotate({ description: "How host access was approved or whether approval is still needed." }),
  generation: Schema.optionalKey(Schema.Natural).annotate({
    description: "Last observed generation used to reject stale lifecycle requests.",
  }),
  commit: commitOid.annotate({ description: "Full Git commit ID from which the workspace was created." }),
  headCommit: Schema.optionalKey(commitOid).annotate({ description: "Full Git ID last seen at HEAD." }),
  branch: Schema.optionalKey(Schema.String).annotate({ description: "Workspace Git branch." }),
  sandbox: Schema.optionalKey(HostAliasName).annotate({ description: "Selected agent sandbox name." }),
  services: Schema.optionalKey(Schema.Array(HostAliasName).check(Schema.isUnique())).annotate({
    description: "Set of services selected by the last start.",
  }),
  claim: Schema.optionalKey(WorkspaceClaim),
  routes: Schema.optionalKey(Schema.Array(Schema.String)).annotate({ description: "Reported app routes." }),
  expiresAt: Schema.optionalKey(timestamp).annotate({ description: "Expiry time as an ISO 8601 timestamp." }),
  expired: Schema.Boolean.annotate({ description: "Whether the workspace has passed its expiry time." }),
  uses: Schema.optionalKey(uses),
  pending: Schema.optionalKey(Schema.Struct(request)).annotate({
    description: "Client request still awaiting a terminal outcome.",
  }),
  observedAt: Schema.optionalKey(timestamp).annotate({ description: "ISO 8601 time of this observation." }),
  fresh: Schema.Boolean.annotate({ description: "True for a live observation, false for a recorded one." }),
  directory: Schema.optionalKey(Schema.String).annotate({
    description: "Workspace folder, disclosed only to the native CLI on the hosting machine.",
  }),
}).annotate({ description: "Live or recorded state of one workspace in a client project." });
export type WorkspaceInfo = typeof WorkspaceInfo.Type;

// ==== Fetched commits

const keptCommits = Schema.Array(
  Schema.Struct({
    name: Schema.String.annotate({ description: "Ref or stash in the workspace that names the commit." }),
    commit: commitOid.annotate({ description: "Commit the name had when it was read." }),
    ref: Schema.String.annotate({ description: "Project ref that now names the commit." }),
  }),
);

export const WorkspaceFetch = Schema.Struct({
  workspaceId,
  projectRoot: Schema.optionalKey(Schema.String).annotate({
    description:
      "Project checkout whose repository holds the refs, disclosed only to the native CLI on the hosting machine.",
  }),
  baseCommit: commitOid.annotate({ description: "Commit the workspace was created from." }),
  headCommit: commitOid.annotate({ description: "Commit the workspace's HEAD named when it was read." }),
  previousCommit: Schema.optionalKey(commitOid).annotate({
    description: "Commit the ref named before this fetch. Absent when there was no ref.",
  }),
  commits: Schema.Natural.annotate({
    description: "Commits on HEAD that neither the base commit nor the previous fetch had.",
  }),
  ref: Schema.String.annotate({ description: "Project ref that now names headCommit." }),
  bytes: Schema.optionalKey(Schema.Natural).annotate({
    description: "Size of the transfer for HEAD. Absent when the project already had it.",
  }),
  sha256: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u))).annotate({
    description: "SHA-256 digest of the transfer for HEAD.",
  }),
  kept: keptCommits.annotate({ description: "Other named commits this fetch put under a ref of their own." }),
  failed: Schema.Array(
    Schema.Struct({
      name: Schema.String.annotate({ description: "Ref or stash in the workspace that names the commit." }),
      commit: commitOid.annotate({ description: "Commit the name had when it was read." }),
      reason: Schema.String.annotate({ description: "Why the commit could not come." }),
    }),
  ).annotate({ description: "Every other name whose commit could not come. They are not counted in left." }),
  left: Schema.Natural.annotate({ description: "Named commits that another fetch still has to bring." }),
  dirty: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Whether a stopped workspace has uncommitted changes or an unfinished Git operation. Absent when Lando did not or could not check.",
  }),
  omitted: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        path: Schema.String.annotate({ description: "Path in the workspace folder." }),
        reason: Schema.Literals(["untracked", "ignored"]).annotate({
          description: "Why Git does not have the path.",
        }),
      }),
    ),
  ).annotate({ description: "Files of a stopped workspace that are in no commit." }),
}).annotate({ description: "Commits brought from a workspace into its project." });
export type WorkspaceFetch = typeof WorkspaceFetch.Type;

// ==== Exported changes

export const WorkspaceExport = Schema.Struct({
  path: Schema.NonEmptyString.annotate({ description: "Path to the saved patch file." }),
  sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)).annotate({
    description: "SHA-256 digest of the patch bytes.",
  }),
  baseCommit: commitOid.annotate({ description: "Commit to which the exported patch applies." }),
  headCommit: commitOid.annotate({ description: "Commit named by workspace HEAD during export." }),
  bytes: Schema.Natural.annotate({ description: "Size of the saved patch in bytes." }),
  complete: Schema.Boolean.annotate({ description: "Whether the export omitted no paths." }),
  omitted: Schema.Array(
    Schema.Struct({
      path: Schema.String.annotate({ description: "Path relative to the workspace root." }),
      reason: Schema.Literals(["untracked", "ignored"]).annotate({
        description: "Why the path is outside the exported tracked changes.",
      }),
    }),
  ).annotate({ description: "Workspace paths left out of the patch." }),
}).annotate({ description: "Receipt for a saved workspace patch." });
export type WorkspaceExport = typeof WorkspaceExport.Type;

// ==== Recovery
// A checkpoint can be resumed; an unknown delivery does not prove a request failed.

const empty = Schema.Record(Schema.String, Schema.Never).annotate({ description: "An empty object." });
const reason = Schema.NonEmptyString.annotate({ description: "Why this choice is available." });
const byWorkspace = {
  args: Schema.Struct({ workspace: workspaceId }).annotate({ description: "The workspace ID to act on." }),
  flags: empty,
  reason,
};
const client = Schema.Literal("client").annotate({ description: "Run on the original client." });
export const WorkspaceAction = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("inspect").annotate({
      description: "Check the outcome without changing the target.",
    }),
    id: Schema.Literal("apps:workspace:status").annotate({ description: "Read-only workspace status." }),
    ...byWorkspace,
    on: Schema.Literals(["client", "target"]).annotate({ description: "Where to inspect the workspace." }),
  }),
  Schema.Struct({
    kind: Schema.Literal("resume").annotate({ description: "Continue the original request." }),
    id: Schema.TemplateLiteral(["apps:workspace:", request.method]).annotate({
      description: "The original lifecycle command.",
    }),
    args: empty,
    flags: Schema.Struct({ request: request.requestId }).annotate({ description: "Original request ID." }),
    on: client,
    reason,
  }),
  Schema.Struct({
    kind: Schema.Literal("supersede").annotate({
      description:
        "Send a new request for the workspace. Once accepted, the original request can no longer resume.",
    }),
    id: Schema.Literals(["apps:workspace:stop", "apps:workspace:start"]).annotate({
      description: "A new stop, or a new start that finishes a partial workspace.",
    }),
    ...byWorkspace,
    on: client,
  }),
]).annotate({ description: "A recovery choice with literal inputs and no host path or secret." });
export type WorkspaceAction = typeof WorkspaceAction.Type;

const delivery = Schema.Literals(["settled", "unfinished", "unknown", "undelivered"]).annotate({
  description:
    "Terminal outcome, resumable checkpoint, no response, or confirmed non-delivery: failure before dispatch or target refusal for a missing prerequisite before admitting or recording the request.",
});
const completed = Schema.optionalKey(Schema.Array(Schema.String)).annotate({
  description: "Steps the target recorded as complete and will not repeat on resume.",
});
const workspace = Schema.optionalKey(WorkspaceInfo);
const next = Schema.Array(WorkspaceAction).annotate({
  description: "Choose one action at a time. Resume and supersede are alternatives, not a sequence.",
});

export const WorkspaceReceipt = Schema.Struct({
  ...request,
  workspaceId,
  delivery,
  machine: Schema.optionalKey(
    Schema.Struct({
      alias: machine,
      installationId: identifier.annotate({ description: "Installation identity pinned for this request." }),
    }),
  ).annotate({ description: "Machine to which this request is bound." }),
  placement: Schema.optionalKey(WorkspacePlacement),
  workspace,
  completed,
  warnings: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "Reconciliation failures on other workspaces.",
  }),
  next,
}).annotate({ description: "What is known about a workspace request, including after a failed delivery." });
export type WorkspaceReceipt = typeof WorkspaceReceipt.Type;

const catalogCount = Schema.Union([Schema.Natural, Schema.Literal("unknown")]);

export const WorkspaceRemoveResult = Schema.Struct({
  workspaceId,
  ref: Schema.optionalKey(Schema.String).annotate({
    description:
      "Project ref that keeps the workspace's HEAD commit. Absent when a branch, tag or other ref already did.",
  }),
  kept: keptCommits.annotate({
    description:
      "Other commits of this workspace that only a ref of their own keeps in the project. The name is a short commit ID when the workspace no longer had one for it.",
  }),
  removed: Schema.Array(Schema.String).annotate({
    description:
      "What was deleted: the workspace folder, and each volume as `volume <name>`. A runtime that was not running cannot name them.",
  }),
  snapshots: Schema.optionalKey(
    Schema.Struct({
      snapshots: catalogCount.annotate({ description: "Snapshots kept." }),
      checkpoints: catalogCount.annotate({ description: "Checkpoints kept." }),
    }),
  ).annotate({ description: "What is kept of the workspace's data. Absent when there is none." }),
  receipt: Schema.optionalKey(WorkspaceReceipt),
}).annotate({ description: "What removing a workspace deleted and what the project keeps of it." });
export type WorkspaceRemoveResult = typeof WorkspaceRemoveResult.Type;

export const WorkspaceStatus = Schema.Struct({
  workspaceId,
  workspace,
  pending: Schema.optionalKey(
    Schema.Struct({
      ...request,
      delivery,
      outcome: Schema.optionalKey(Schema.String).annotate({ description: "Recorded request outcome." }),
      completed,
    }),
  ).annotate({ description: "What the target knows about the pending request, even after removal." }),
  next,
}).annotate({ description: "Workspace observation and request progress without running reconciliation." });
export type WorkspaceStatus = typeof WorkspaceStatus.Type;
