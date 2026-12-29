import {
  WorkspaceAdmissionError,
  WorkspaceMachineError,
  WorkspaceNotStartedError,
  WorkspaceRemoveRefusedError,
  WorkspaceRequestError,
  WorkspaceSourceError,
} from "@lando/sdk/errors";
import { WorkspaceInfo, WorkspaceReceipt } from "@lando/sdk/schema";
import { defineTransitions } from "@lando/sdk/transitions";
import { Schema } from "effect";
import { WorkspaceGeneration, WorkspaceIdentifier, WorkspaceIntent, intentDigest } from "./intent.ts";
import { RecordedOwnerFailure } from "./owner-failure.ts";
import {
  Digest,
  Workflow,
  WorkspaceStep,
  isGuardedStep,
  workflowMatches,
  workflowSteps,
} from "./target-workflow.ts";

const JournalEntry = Schema.Struct({
  step: WorkspaceStep,
  token: WorkspaceIdentifier,
  guardDigest: Schema.optionalKey(Digest),
}).check(
  Schema.makeFilter(({ step, guardDigest }) => isGuardedStep(step) === (guardDigest !== undefined), {
    expected: "removal guard evidence for destroy and prune only",
  }),
);
export type JournalEntry = typeof JournalEntry.Type;

const Journal = Schema.Struct({
  state: Schema.Literals(["in-flight", "checkpoint"]),
  generation: WorkspaceGeneration,
  workflow: Workflow,
  completed: Schema.Array(WorkspaceStep),
  pending: Schema.optionalKey(JournalEntry),
});
export type TargetJournal = typeof Journal.Type;

const journalMatches = (intent: WorkspaceIntent, journal: TargetJournal) => {
  const { completed, pending, workflow } = journal;
  const steps = workflowSteps(workflow);
  return (
    journal.generation === intent.generation + 1 &&
    workflowMatches(intent, workflow) &&
    (workflow.kind !== "removeAbsentAfterDestroy" || completed[0] === "destroy") &&
    completed.every((step, index) => step === steps[index]) &&
    (pending === undefined ||
      (pending.step === steps[completed.length] &&
        (!isGuardedStep(pending.step) ||
          (workflow.kind === "remove" && pending.guardDigest === workflow.inspectionDigest))))
  );
};

const Failure = Schema.Union([
  RecordedOwnerFailure,
  WorkspaceMachineError.mapFields(
    ({ reason, denial }) => ({ tag: Schema.Literal("machine"), reason, denial }),
    // The SDK's cross-field check reads only reason and denial.
    { unsafePreserveChecks: true },
  ),
  Schema.Struct({ tag: Schema.Literal("admission"), reason: WorkspaceAdmissionError.fields.reason }),
  Schema.Struct({
    tag: Schema.Literal("request"),
    reason: WorkspaceRequestError.fields.reason.check(
      Schema.makeFilter((reason) => reason !== "removed", { expected: "a recordable request reason" }),
    ),
  }),
  Schema.Struct({ tag: Schema.Literal("source"), reason: WorkspaceSourceError.fields.reason }),
  Schema.Struct({ tag: Schema.Literal("start"), reason: WorkspaceNotStartedError.fields.reason }),
  Schema.Struct({ tag: Schema.Literal("remove"), reason: WorkspaceRemoveRefusedError.fields.reason }),
  Schema.Struct({ tag: Schema.Literal("not-found"), reason: Schema.Literal("unknown") }),
]);
export type TargetFailure = typeof Failure.Type;

const RecordedReceipt = Schema.Struct({
  ...WorkspaceReceipt.fields,
  placement: Schema.optionalKey(Schema.Never),
  workspace: Schema.optionalKey(
    Schema.Struct({
      ...WorkspaceInfo.fields,
      directory: Schema.optionalKey(Schema.Never),
      routes: Schema.optionalKey(Schema.Never),
    }),
  ),
});
export type RecordedReceipt = typeof RecordedReceipt.Type;
export type RecordedInfo = NonNullable<RecordedReceipt["workspace"]>;

const settledFields = { state: Schema.Literal("settled"), receipt: RecordedReceipt };
const Settled = Schema.Union([
  Schema.Struct({ ...settledFields, verdict: Schema.Literal("refreshed") }),
  Schema.Struct({ ...settledFields, verdict: Schema.Literal("refused"), failure: Failure }),
  Schema.Struct({ ...settledFields, verdict: Schema.Literal("succeeded"), workflow: Workflow }),
  Schema.Struct({
    ...settledFields,
    verdict: Schema.Literal("failed"),
    workflow: Workflow,
    failure: Failure,
  }),
]);
type TargetVerdict = typeof Settled.Type;
export const settledOutcome = (result: TargetVerdict) => {
  switch (result.verdict) {
    case "succeeded":
    case "refreshed":
      return "success";
    case "refused":
    case "failed":
      return result.failure.reason;
  }
};

const receiptMatches = (intent: WorkspaceIntent, result: TargetVerdict) => {
  const { receipt, verdict } = result;
  const { machine, workspace, completed } = receipt;
  if (
    receipt.requestId !== intent.requestId ||
    receipt.workspaceId !== intent.workspaceId ||
    receipt.method !== intent.method ||
    receipt.delivery !== "settled" ||
    machine?.alias !== intent.machine.alias ||
    machine.installationId !== intent.machine.installationId ||
    receipt.next.length !== 0 ||
    (workspace !== undefined &&
      (workspace.workspaceId !== intent.workspaceId ||
        workspace.name !== intent.name ||
        workspace.generation === undefined ||
        workspace.generation === 0 ||
        workspace.state === "pending" ||
        workspace.fresh ||
        workspace.pending !== undefined ||
        workspace.uses !== undefined ||
        workspace.headCommit !== undefined ||
        !Schema.is(WorkspaceGeneration)(workspace.generation) ||
        (intent.method === "create" && workspace.commit !== intent.commit)))
  ) {
    return false;
  }
  if (workspace?.state === "running" && workspace.claim === undefined) return false;
  if ((workspace?.state === "stopped" || workspace?.state === "removing") && workspace.claim !== undefined)
    return false;
  if (verdict === "refused") {
    return (
      completed === undefined &&
      (workspace === undefined ||
        (intent.method !== "create" &&
          result.failure.tag !== "machine" &&
          ((result.failure.tag === "request" && result.failure.reason === "stale") ||
            workspace.generation === intent.generation)))
    );
  }
  if (workspace?.generation !== intent.generation + 1) return false;
  if (verdict === "refreshed") {
    return intent.method === "start" && workspace.state === "running" && completed === undefined;
  }
  if (completed === undefined || !workflowMatches(intent, result.workflow)) return false;
  if (intent.method === "create" && workspace.branch === undefined) return false;
  const { method } = intent;
  const steps = workflowSteps(result.workflow);
  if (verdict === "failed") {
    if (workspace.state !== "stopped" || workspace.reason !== result.failure.reason) return false;
    if (result.workflow.kind === "remove")
      return result.failure.tag === "remove" && result.failure.reason === "changed" && completed.length === 0;
    if (method !== "create" && method !== "start") return false;
    if (completed.length !== steps.length - 1 && completed.length !== steps.length) return false;
  } else if (
    workspace.state !== (method === "remove" ? "removing" : method === "stop" ? "stopped" : "running") ||
    completed.length !== steps.length
  ) {
    return false;
  }
  return completed.every((step, index) => step === steps[index]);
};

export const TargetRequest = Schema.Struct({
  intent: WorkspaceIntent,
  digest: Digest,
  result: Schema.Union([Journal, Settled]),
}).check(
  Schema.makeFilter(
    ({ intent, digest, result }) =>
      digest === intentDigest(intent) &&
      (result.state === "settled" ? receiptMatches(intent, result) : journalMatches(intent, result)),
    { expected: "a receipt or reachable journal and digest for the frozen request" },
  ),
);
export type TargetRequest = typeof TargetRequest.Type;
export const targetRequestTransitions = defineTransitions<"absent" | TargetRequest["result"]["state"]>()({
  admit: { from: ["absent", "checkpoint"], to: "in-flight" },
  journal: { from: ["in-flight"] },
  checkpoint: { from: ["in-flight"], to: "checkpoint" },
  settle: { from: ["absent", "in-flight"], to: "settled" },
});
