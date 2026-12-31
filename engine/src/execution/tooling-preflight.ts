import { EVENT_COMMAND_APPROVAL } from "@lando/landofile/event-commands";
import {
  type EventHostTargets,
  eventStepHostSites,
  isInactiveEventStep,
  stepNamesHost,
  toolingHostSites,
} from "@lando/landofile/host-code";
import { ExecutionPolicyError } from "@lando/sdk/errors";
import type { AppPlan, EventStep, LandofileEventName, ToolingTaskShape } from "@lando/sdk/schema";
import { Effect } from "effect";
import { runnableCompiledSteps } from "../planner/effective-events.ts";
import { effectiveToolingForPlan } from "../planner/effective-tooling.ts";
import { eventReach } from "../project-approval/event-reach.ts";
import { ExecutionAdmission, preflightHost } from "./admission.ts";

const unresolved = () =>
  new ExecutionPolicyError({
    message: "This invocation has host work whose operation cannot be determined before execution.",
    remediation: "Use explicit host or service targets for each task and hook.",
  });

const checkTask = Effect.fnUntraced(function* (task: ToolingTaskShape) {
  for (const site of toolingHostSites(task)) {
    if (site.reach === "unresolved") return yield* unresolved();
    // Only the task's top-level cmd accepts argv. Vars and cmds entries use shell text.
    yield* preflightHost(site.command[0] === "cmd" && Array.isArray(task.cmd) ? "host-argv" : "host-shell");
  }
});

// Reach lists a referring hook before the task and hook sites it reaches.
// Only skip that wrapper for known tooling, never for a built-in command or script.
const wrapsTask = (step: EventStep, tasks: EventHostTargets["tasks"]) => {
  if (typeof step === "string") return false;
  if (step.task !== undefined) return Object.hasOwn(tasks, step.task);
  const id = step.lando;
  return (
    id?.startsWith("app:") && !Object.hasOwn(EVENT_COMMAND_APPROVAL, id) && Object.hasOwn(tasks, id.slice(4))
  );
};

/** Check known operation kinds before input or approval. Dispatch still owns cwd and live authorization. */
export const preflightToolingHost = Effect.fnUntraced(function* (
  plan: AppPlan,
  name: string,
  task: ToolingTaskShape,
  bracketed: boolean,
) {
  if ((yield* ExecutionAdmission) === undefined) return;
  yield* checkTask(task);
  if (bracketed) yield* preflightEventHost(plan, [`pre-${name}`, `post-${name}`]);
});

/** Inspect only steps eligible for dispatch, including nested tooling brackets. */
export const preflightEventHost = Effect.fnUntraced(function* (
  plan: AppPlan,
  events: readonly LandofileEventName[],
) {
  if (!plan.events || (yield* ExecutionAdmission) === undefined) return;
  const active = Object.fromEntries(
    Object.entries(plan.events).map(([event, entries]) => [event, runnableCompiledSteps(entries)]),
  );
  const { fired, creates } = eventReach({ ...plan, events: active }, events);
  // Approval includes every lifecycle event when a command may create the app.
  // Only activation can determine the actual hooks, so do not infer a grant here.
  if (creates) {
    return yield* new ExecutionPolicyError({
      message: "This hook may create the app or select a command at runtime.",
      remediation: "Use explicit hooks that do not require app creation.",
    });
  }

  // Use the existing task/command reach rules with both project and host hooks.
  // Unknown names may be scripts. Do not inspect disk or assume they are container work.
  const targets: EventHostTargets = {
    tasks: effectiveToolingForPlan(plan) ?? {},
    events: Object.fromEntries(
      Object.entries(active).map(([event, entries]) => [
        event,
        entries.map(({ sourceIndex: index, step }) => ({ index, step })),
      ]),
    ),
    isScript: () => true,
    outsideFiles: new Map(),
  };
  for (const event of fired) {
    for (const { step } of targets.events[event] ?? []) {
      if (isInactiveEventStep(step)) continue;
      for (const site of eventStepHostSites(step, targets)) {
        if (site.reach === "unresolved") return yield* unresolved();
        if (site.kind === "task") {
          const nested = targets.tasks[site.name];
          if (!nested) return yield* unresolved();
          yield* checkTask(nested);
        } else if (site.kind === "event" || site.kind === "step") {
          const leaf = site.kind === "event" ? site.step : step;
          if (site.kind === "event" && wrapsTask(leaf, targets.tasks)) continue;
          if (!stepNamesHost(leaf)) return yield* unresolved();
          yield* preflightHost("host-shell");
        } else {
          return yield* unresolved();
        }
      }
    }
  }
});
