import { resolve } from "node:path";

import { buildDrupalJourneyPlan, classifyDrupalJourney } from "./drupal-journey.ts";
import { buildRailsJourneyPlan, classifyRailsJourney } from "./rails-journey.ts";
import {
  DRUPAL_JOURNEY_COMPOSER_TIMEOUT_MS,
  DRUPAL_JOURNEY_SITE_INSTALL_TIMEOUT_MS,
  DRUPAL_JOURNEY_START_TIMEOUT_MS,
  type WorkflowPerformanceCommand,
  type WorkflowPerformanceCommandResult,
} from "./workflow-performance-command.ts";
import type { WorkflowPerformanceStepId } from "./workflow-performance-identifiers.ts";
import type { WorkflowPerformanceLanePlan } from "./workflow-performance-plan.ts";

export const performanceCommand = (
  id: WorkflowPerformanceStepId,
  argv: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): WorkflowPerformanceCommand => ({ id, argv, cwd, env });

export const withWorkflowPerformanceDiagnostics = (
  env: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string | undefined>> => ({
  ...env,
  LANDO_DEBUG_CAUSE_CHAIN: "1",
  LANDO_RENDERER: "json",
});

export const runUntilFailure = async (
  commands: readonly WorkflowPerformanceCommand[],
  runCommand: (command: WorkflowPerformanceCommand) => Promise<WorkflowPerformanceCommandResult>,
): Promise<readonly WorkflowPerformanceCommandResult[]> => {
  const results: WorkflowPerformanceCommandResult[] = [];
  for (const next of commands) {
    const result = await runCommand(next);
    results.push(result);
    if (result.exitCode !== 0) break;
  }
  return results;
};

export const buildMeasuredCommands = (input: {
  readonly lane: WorkflowPerformanceLanePlan;
  readonly binary: string;
  readonly appRoot: string;
  readonly fixturePath?: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): readonly WorkflowPerformanceCommand[] => {
  const { lane, binary, appRoot, fixturePath, env } = input;
  const diagnosticEnv = withWorkflowPerformanceDiagnostics(env);
  if (lane.id === "cold-first-start")
    return [performanceCommand("start", [binary, "start"], appRoot, diagnosticEnv)];
  if (lane.id === "warm-stop-start") {
    return [
      performanceCommand("stop", [binary, "stop"], appRoot, diagnosticEnv),
      performanceCommand("start", [binary, "start"], appRoot, diagnosticEnv),
    ];
  }
  if (lane.id === "unchanged-rebuild") {
    return [performanceCommand("rebuild", [binary, "rebuild", "--yes"], appRoot, diagnosticEnv)];
  }
  if (lane.id.endsWith("-import") && fixturePath !== undefined) {
    return [
      performanceCommand(
        "db:import",
        [binary, "db:import", fixturePath, "--service", "database", "--yes"],
        appRoot,
        diagnosticEnv,
      ),
    ];
  }
  if (lane.id.endsWith("-snapshot-restore")) {
    return [
      performanceCommand(
        "db:restore",
        [binary, "db:restore", "workflow-perf-prepared", "--service", "database", "--yes"],
        appRoot,
        diagnosticEnv,
      ),
    ];
  }
  const name = appRoot.split("/").at(-1) ?? `${lane.id}-perf`;
  const plan =
    lane.id === "drupal-journey"
      ? buildDrupalJourneyPlan({ binary, name })
      : buildRailsJourneyPlan({ binary, name });
  const parent = resolve(appRoot, "..");
  return plan.map((step) => {
    const command = performanceCommand(
      step.id,
      step.argv,
      step.id === "init" ? parent : appRoot,
      diagnosticEnv,
    );
    // Drupal start runs the recipe scaffold build.app step; raise only that command's budget.
    if (lane.id === "drupal-journey" && step.id === "start") {
      return { ...command, timeoutMs: DRUPAL_JOURNEY_START_TIMEOUT_MS };
    }
    // 11.4 pin/remove/require Composer solves are lane-local, not a global composer budget.
    if (
      lane.id === "drupal-journey" &&
      (step.id === "pin-core" || step.id === "remove-drush" || step.id === "require-drush")
    ) {
      return { ...command, timeoutMs: DRUPAL_JOURNEY_COMPOSER_TIMEOUT_MS };
    }
    if (lane.id === "drupal-journey" && step.id === "site-install") {
      return { ...command, timeoutMs: DRUPAL_JOURNEY_SITE_INSTALL_TIMEOUT_MS };
    }
    return command;
  });
};

export const validateJourneyResults = (input: {
  readonly lane: WorkflowPerformanceLanePlan;
  readonly binary: string;
  readonly appRoot: string;
  readonly results: readonly WorkflowPerformanceCommandResult[];
}): readonly WorkflowPerformanceCommandResult[] => {
  const { lane, binary, appRoot, results } = input;
  if (lane.id !== "drupal-journey" && lane.id !== "rails-journey") return results;
  const name = appRoot.split("/").at(-1) ?? `${lane.id}-perf`;
  const classification =
    lane.id === "drupal-journey"
      ? classifyDrupalJourney(
          buildDrupalJourneyPlan({ binary, name }).map((step, index) => ({
            id: step.id,
            exitCode: results[index]?.exitCode ?? 1,
            stdout: results[index]?.stdout ?? "",
            stderr: results[index]?.stderr ?? "missing journey step",
          })),
        )
      : classifyRailsJourney(
          buildRailsJourneyPlan({ binary, name }).map((step, index) => ({
            id: step.id,
            exitCode: results[index]?.exitCode ?? 1,
            stdout: results[index]?.stdout ?? "",
            stderr: results[index]?.stderr ?? "missing journey step",
          })),
        );
  return classification.outcome === "passed"
    ? results
    : [
        ...results,
        {
          id: "validate:journey",
          durationMs: 0,
          exitCode: 1,
          stdout: "",
          stderr: classification.reason,
        },
      ];
};
