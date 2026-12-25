import { Effect } from "effect";
import { WorkflowAcquisition } from "./acquisition.ts";
import type { GithubActionsWorkflowError } from "./errors.ts";
import { inspectWorkflow } from "./inspect.ts";
import {
  type InspectedWorkflow,
  type WorkflowInspection,
  decodeListWorkflowsOptions,
} from "./inspection-schema.ts";
import { readInventory, unreadWorkflow } from "./inventory.ts";

const listWorkflowsWithAcquisition = Effect.fn("GithubActions.listWorkflows")(function* (
  input: unknown,
): Effect.fn.Return<WorkflowInspection, GithubActionsWorkflowError, WorkflowAcquisition> {
  const options = yield* decodeListWorkflowsOptions(input);
  const workflows: InspectedWorkflow[] = [];
  for (const entry of yield* readInventory(options)) {
    switch (entry.status) {
      case "read":
        workflows.push(yield* inspectWorkflow(entry.name, entry.content));
        break;
      case "failed":
      case "uninspected":
        workflows.push(unreadWorkflow(entry));
        break;
      default: {
        const exhaustive: never = entry;
        return exhaustive;
      }
    }
  }
  const summary = {
    discovered: workflows.length,
    inspected: workflows.filter((row) => row.status === "inspected").length,
    failed: workflows.filter((row) => row.status === "failed").length,
    uninspected: workflows.filter((row) => row.status === "uninspected").length,
  };
  return {
    workflows,
    summary,
    complete: summary.uninspected === 0,
    diagnosticsTruncated: workflows.some((row) => row.diagnosticsTruncated),
    assessment: "execution-unassessed",
  };
});

export const listWorkflowsFromInput = (
  input: unknown,
): Effect.Effect<WorkflowInspection, GithubActionsWorkflowError> =>
  listWorkflowsWithAcquisition(input).pipe(Effect.provide(WorkflowAcquisition.layer));
