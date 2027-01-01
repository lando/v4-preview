import { EVENT_COMMAND_APPROVAL } from "@lando/landofile/event-commands";
import {
  type EventHostTargets,
  eventStepHostSites,
  isInactiveEventStep,
  stepNamesHost,
  toolingHostSites,
} from "@lando/landofile/host-code";
import { normalizeToolingTask } from "@lando/landofile/tooling-normalize";
import { ExecutionPolicyError } from "@lando/sdk/errors";
import type { AppPlan, EventStep, LandofileEventName, ToolingTaskShape } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { runnableCompiledSteps } from "../planner/effective-events.ts";
import { effectiveToolingForPlan } from "../planner/effective-tooling.ts";
import { eventReach } from "../project-approval/event-reach.ts";
import { ExecutionAdmission, preflightHost, requireUnmanagedService } from "./admission.ts";
import { authorizeToolingService, preflightToolingServices } from "./tooling-service.ts";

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
  if (bracketed) yield* preflightEventHost(plan, [`pre-${name}`, `post-${name}`], true);
});

/** Inspect only steps eligible for dispatch, including nested tooling brackets. */
export const preflightEventHost = Effect.fnUntraced(function* (
  plan: AppPlan,
  events: readonly LandofileEventName[],
  toolingBrackets = false,
) {
  if (!plan.events || (yield* ExecutionAdmission) === undefined) return;
  const active = Object.fromEntries(
    Object.entries(plan.events).map(([event, entries]) => [event, runnableCompiledSteps(entries)]),
  );
  const { fired, creates, seen, usesPlan } = eventReach({ ...plan, events: active }, events);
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

  // Only tooling brackets are covered here. A running-service grant never
  // authorizes creating a one-off container or invoking a lifecycle command.
  if (!toolingBrackets) return;
  if (usesPlan) return yield* requireUnmanagedService;
  for (const event of seen) {
    for (const { step, source } of active[event] ?? []) {
      if (source === "host" || isInactiveEventStep(step) || stepNamesHost(step)) continue;
      if (typeof step !== "string" && (step.task !== undefined || step.lando !== undefined)) {
        const name = step.task ?? step.lando?.slice(4);
        const task = name && wrapsTask(step, targets.tasks) ? targets.tasks[name] : undefined;
        if (!name || !task) return yield* requireUnmanagedService;
        const nested = normalizeToolingTask(name, task);
        if (Result.isFailure(nested)) return yield* requireUnmanagedService;
        yield* preflightToolingServices(plan, nested.success, task, "hook");
        continue;
      }
      const owner = event.replace(/^(?:pre|post)-/u, "");
      const inherited = targets.tasks[owner]?.service;
      const service =
        (typeof step === "string" ? undefined : step.service) ??
        (inherited === ":host" ? undefined : inherited);
      const user = typeof step === "string" ? undefined : step.user;
      yield* authorizeToolingService(plan, owner, service, user, "hook");
    }
  }
});
