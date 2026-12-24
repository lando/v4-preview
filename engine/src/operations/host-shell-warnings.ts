import {
  type AppPlan,
  type EventStep,
  type LandoCommandWarning,
  formatValidationIssuePath,
} from "@lando/sdk/schema";
import { effectiveToolingForPlan } from "../planner/effective-tooling.ts";
import { RESERVED_EVENT_NAMES } from "../planner/event-names.ts";
import { hostEventCommands, hostToolingCommands } from "../planner/host-shell-issues.ts";
import { invocationAuthorityForPlan } from "../planner/invocation-authority.ts";
import { bunShellDialectIssues, describeBunShellIssue } from "../services/bun-shell-dialect.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";

/**
 * Host tooling tasks and task-bracket event steps that Bun Shell can't run. Planning doesn't
 * fail on them, because they only run on request, so these warnings tell people early.
 */
export const selectHostShellWarnings = (plan: AppPlan): readonly LandoCommandWarning[] => {
  const sites = invocationAuthorityForPlan(plan)?.sites ?? [];
  // Project steps keep their authored index so a warning points at `events.<name>[i]`.
  const tasks = effectiveToolingForPlan(plan) ?? {};
  const taskHooks: Record<string, EventStep[]> = {};
  for (const [name, steps] of Object.entries(plan.events ?? {})) {
    if (RESERVED_EVENT_NAMES.has(name)) continue;
    const authored: EventStep[] = [];
    for (const step of steps) if (step.source === "project") authored[step.sourceIndex] = step.step;
    taskHooks[name] = authored;
  }
  return [...hostToolingCommands(tasks, sites), ...hostEventCommands(taskHooks, sites, tasks)].flatMap(
    (command) => {
      const issue = bunShellDialectIssues(command.command)[0];
      if (issue === undefined) return [];
      const path = formatValidationIssuePath(command.path);
      return [
        {
          code: "LANDO_HOST_SHELL_SYNTAX",
          message: `${path}: ${describeBunShellIssue(issue)} The command fails when it runs.`,
          remediation: `${issue.suggestion} Run lando app:config:lint to see every finding.`,
          context: { path },
        } satisfies LandoCommandWarning,
      ];
    },
  );
};

/** Publishes each warning for machine output and for people, once per command. */
export const publishHostShellWarnings = (plan: AppPlan) =>
  publishCommandWarnings(selectHostShellWarnings(plan));
