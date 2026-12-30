import { Schema } from "effect";
import type { WorkspaceIntent } from "./intent.ts";

export const WorkspaceStep = Schema.Literals(["checkout", "activate", "stop", "destroy", "prune"]);
export type WorkspaceStep = typeof WorkspaceStep.Type;

export const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));

export const workflowSteps = {
  create: ["checkout", "activate"],
  start: ["activate"],
  stop: ["stop"],
  remove: ["destroy", "prune"],
} as const satisfies Record<WorkspaceIntent["method"], readonly WorkspaceStep[]>;
