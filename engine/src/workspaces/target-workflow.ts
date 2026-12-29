import { Schema } from "effect";
import type { WorkspaceIntent } from "./intent.ts";

export const WorkspaceStep = Schema.Literals([
  "import",
  "worktree",
  "clear-staging",
  "activate",
  "stop",
  "destroy",
  "prune",
]);
export type WorkspaceStep = typeof WorkspaceStep.Type;

export const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));
export const Workflow = Schema.Union([
  Schema.Struct({ kind: Schema.Literals(["create", "createWithImport", "start", "stop"]) }),
  Schema.Struct({ kind: Schema.Literal("remove"), inspectionDigest: Digest }),
  Schema.Struct({ kind: Schema.Literal("removeAbsent"), proofDigest: Digest }),
  Schema.Struct({
    kind: Schema.Literal("removeAbsentAfterDestroy"),
    proofDigest: Digest,
    inspectionDigest: Digest,
  }),
]);
export type Workflow = typeof Workflow.Type;

const create = ["worktree", "clear-staging", "activate"] as const;
const steps = {
  create,
  createWithImport: ["import", ...create],
  start: ["activate"],
  stop: ["stop"],
  remove: ["destroy", "prune", "clear-staging"],
  removeAbsent: ["clear-staging"],
  removeAbsentAfterDestroy: ["destroy", "clear-staging"],
} as const satisfies Record<Workflow["kind"], readonly WorkspaceStep[]>;

export const workflowSteps = (workflow: Workflow): readonly WorkspaceStep[] => steps[workflow.kind];
export const workflowMatches = (intent: WorkspaceIntent, workflow: Workflow) => {
  switch (workflow.kind) {
    case "create":
    case "start":
    case "stop":
      return intent.method === workflow.kind;
    case "createWithImport":
      return intent.method === "create" && !intent.noTransfer;
    case "remove":
    case "removeAbsent":
    case "removeAbsentAfterDestroy":
      return intent.method === "remove";
  }
};

export const isGuardedStep = (step: WorkspaceStep) => step === "destroy" || step === "prune";
