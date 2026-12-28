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
    description: "Worktree directory, disclosed only to the native CLI on the hosting machine.",
  }),
}).annotate({ description: "Live or recorded state of one workspace in a client project." });
export type WorkspaceInfo = typeof WorkspaceInfo.Type;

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
const prerequisite = Schema.Literal("prerequisite").annotate({
  description: "Resolve a prerequisite without resuming or superseding the request.",
});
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
      description: "Stop to release resources. Once accepted, the original request can no longer resume.",
    }),
    id: Schema.Literal("apps:workspace:stop").annotate({ description: "A new stop request." }),
    ...byWorkspace,
    on: client,
  }),
  Schema.Struct({
    kind: prerequisite,
    id: Schema.Literal("app:trust").annotate({ description: "Review workspace access on the host." }),
    args: empty,
    flags: empty,
    on: Schema.Literal("target").annotate({ description: "A person must run this on the host." }),
    reason,
  }),
  Schema.Struct({
    kind: prerequisite,
    id: Schema.Literal("apps:workspace:fetch").annotate({ description: "Preserve workspace commits." }),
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
