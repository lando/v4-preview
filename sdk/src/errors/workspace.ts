import { Schema } from "effect";
import { WorkspaceInfo, WorkspaceReceipt } from "../schema/workspace.ts";
import { workspaceMachineDenial } from "../schema/workspace-placement.ts";

const workspaceFields = {
  message: Schema.String,
  remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  context: Schema.optionalKey(Schema.Struct({ receipt: WorkspaceReceipt })),
};

export class WorkspaceUnavailableError extends Schema.TaggedError<WorkspaceUnavailableError>()(
  "WorkspaceUnavailableError",
  { ...workspaceFields, reason: Schema.Literal("prerequisite-missing") },
) {}

export class WorkspaceMachineError extends Schema.TaggedError<WorkspaceMachineError>()(
  "WorkspaceMachineError",
  Schema.Struct({
    ...workspaceFields,
    reason: Schema.Literals([
      "unknown-alias",
      "not-bound",
      "unreachable",
      "host-unverified",
      "host-key-changed",
      "account-mismatch",
      "installation-mismatch",
      "command-missing",
      "not-lando-v4",
      "in-use",
      "unknown-offer",
      "offer-exists",
      "protocol",
      "denied",
    ]),
    denial: Schema.optionalKey(workspaceMachineDenial),
  }).check(
    Schema.makeFilter(({ reason, denial }) => (reason === "denied") === (denial !== undefined), {
      expected: "a denial detail exactly when the target denied the request",
    }),
  ),
) {}

export class WorkspaceRequestError extends Schema.TaggedError<WorkspaceRequestError>()(
  "WorkspaceRequestError",
  {
    ...workspaceFields,
    reason: Schema.Literals([
      "unknown-request",
      "intent-changed",
      "name-in-use",
      "stale",
      "invalid-state",
      "removed",
    ]),
  },
) {}

export class WorkspaceNotFoundError extends Schema.TaggedError<WorkspaceNotFoundError>()(
  "WorkspaceNotFoundError",
  { ...workspaceFields, reason: Schema.Literal("unknown") },
) {}

export class WorkspaceNotStartedError extends Schema.TaggedError<WorkspaceNotStartedError>()(
  "WorkspaceNotStartedError",
  {
    ...workspaceFields,
    reason: Schema.Literals(["approval-required", "start-failed", "agent-not-permitted"]),
  },
) {}

export class WorkspaceRunError extends Schema.TaggedError<WorkspaceRunError>()("WorkspaceRunError", {
  ...workspaceFields,
  reason: Schema.Literals([
    "approval-required",
    "unknown-task",
    "invalid-input",
    "sensitive-input",
    "host-task",
    "destructive-task",
    "unresolved-task",
    "agent-not-permitted",
    "not-running",
  ]),
}) {}

export class WorkspaceExecError extends Schema.TaggedError<WorkspaceExecError>()("WorkspaceExecError", {
  ...workspaceFields,
  reason: Schema.Literals([
    "approval-required",
    "host-exec-forbidden",
    "no-primary-service",
    "unknown-service",
    "agent-not-permitted",
    "not-running",
    "no-sandbox",
    "non-interactive",
  ]),
}) {}

export class WorkspacePreviewError extends Schema.TaggedError<WorkspacePreviewError>()(
  "WorkspacePreviewError",
  {
    ...workspaceFields,
    reason: Schema.Literals(["approval-required", "not-running", "preview-unavailable", "non-interactive"]),
  },
) {}

export class WorkspaceAdmissionError extends Schema.TaggedError<WorkspaceAdmissionError>()(
  "WorkspaceAdmissionError",
  {
    ...workspaceFields,
    reason: Schema.Literals([
      "over-budget",
      "host-pressure",
      "budget-unknown",
      "quota",
      "no-candidate",
      "wait-expired",
      "busy",
      "in-progress",
    ]),
    uses: WorkspaceInfo.fields.uses,
  },
) {}

export class WorkspaceUncertainError extends Schema.TaggedError<WorkspaceUncertainError>()(
  "WorkspaceUncertainError",
  { ...workspaceFields, reason: Schema.Literals(["response-lost", "timeout", "outcome-unknown"]) },
) {}

export class WorkspaceUseEndedError extends Schema.TaggedError<WorkspaceUseEndedError>()(
  "WorkspaceUseEndedError",
  {
    ...workspaceFields,
    reason: Schema.Literals(["revoked", "approval-revoked", "app-stopped", "expired"]),
  },
) {}

export class WorkspaceRemoveRefusedError extends Schema.TaggedError<WorkspaceRemoveRefusedError>()(
  "WorkspaceRemoveRefusedError",
  {
    ...workspaceFields,
    reason: Schema.Literals([
      "not-host",
      "not-stopped",
      "dirty",
      "untracked",
      "ignored",
      "unmerged",
      "main-checkout",
      "submodule",
      "linked-worktree",
      "not-deletable",
      "changed",
      "replaced",
      "recreated",
    ]),
    items: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
      description:
        "What to act on: refs for unmerged, worktree names for linked-worktree, services and volumes for recreated, and paths relative to the workspace folder for dirty, untracked, ignored, submodule and not-deletable.",
    }),
  },
) {}

export class WorkspaceSourceError extends Schema.TaggedError<WorkspaceSourceError>()("WorkspaceSourceError", {
  ...workspaceFields,
  reason: Schema.Literals([
    "not-a-repository",
    "not-main-worktree",
    "not-an-app",
    "commit-missing",
    "base-missing",
    "incomplete-history",
    "source-dirty",
    "app-plugins",
    "git-redirected",
    "too-large",
    "invalid-bundle",
    "unstable",
  ]),
}) {}

export class WorkspaceExportError extends Schema.TaggedError<WorkspaceExportError>()("WorkspaceExportError", {
  ...workspaceFields,
  reason: Schema.Literals([
    "not-stopped",
    "too-large",
    "unstable",
    "unrepresentable",
    "output-exists",
    "output-unsafe",
    "output-in-source",
    "base-missing",
  ]),
}) {}
