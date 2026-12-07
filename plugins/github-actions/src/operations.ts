import type { Effect } from "effect";
import type { GithubActionsWorkflowError } from "./errors.ts";
import { listWorkflowsFromInput } from "./list.ts";
import { planWorkflowsFromInput } from "./plan.ts";
import type { GithubActionsPlanError } from "./plan-errors.ts";
import type {
  ListWorkflowsOptions,
  PlanWorkflowsOptions,
  WorkflowInspection,
  WorkflowPlanReport,
} from "./schema.ts";

export { type GitComparison, type ReadGitChangesOptions, readGitChanges } from "./git-changes.ts";
export type { GithubActionsGitChangesError } from "./git-changes-error.ts";

export const listWorkflows = (
  options: ListWorkflowsOptions,
): Effect.Effect<WorkflowInspection, GithubActionsWorkflowError> => listWorkflowsFromInput(options);

/** Plan which workflows one event would start, offline, from the local workflow files. */
export const planWorkflows = (
  options: PlanWorkflowsOptions,
): Effect.Effect<WorkflowPlanReport, GithubActionsPlanError | GithubActionsWorkflowError> =>
  planWorkflowsFromInput(options);
