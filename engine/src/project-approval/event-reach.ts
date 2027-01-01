import { sitesUnder } from "@lando/landofile/compiled-sites";
import { isInactiveEventStep, isTemplated, valuesOfItems } from "@lando/landofile/host-code";
import {
  AppLifecycleEventName,
  type AppPlan,
  type EventStepPlan,
  type LandofileEventName,
} from "@lando/sdk/schema";
import { builtInEventCommands } from "../composition.ts";
import { eventHasData } from "../planner/event-names.ts";
import { invocationAuthorityForPlan } from "../planner/invocation-authority.ts";
import { planUsesEphemeralSteps } from "../planner/resource-capabilities.ts";

/** Lando's own commands that plan the app to create it. */
const CREATE_COMMANDS: ReadonlySet<string> = new Set([
  "app:cache:refresh",
  "app:rebuild",
  "app:restart",
  "app:start",
  "app:storage:reset",
]);

/** The events that a stop runs. */
export const STOP_EVENTS = ["pre-init", "post-init", "pre-stop", "post-stop"] as const;
const DESTROY_EVENTS = [...STOP_EVENTS, "pre-destroy", "post-destroy"] as const;

/** The names that `field` of a step may have when it runs, or nothing when only the run knows them. */
export const stepFieldValues = (
  plan: AppPlan,
  event: string,
  { source, sourceIndex, step }: EventStepPlan,
  field: "lando" | "task",
): readonly string[] | undefined => {
  if (typeof step === "string") return [];
  const name = field in step ? Reflect.get(step, field) : undefined;
  if (typeof name !== "string") return [];
  if (!isTemplated(name)) return [name];
  const sites = invocationAuthorityForPlan(plan)?.sites ?? [];
  const own = sitesUnder(sites, [source === "host" ? "hostEvents" : "events", event, sourceIndex]);
  return valuesOfItems(step, field, own, eventHasData(event));
};

/**
 * Whether a step of `events`, or of the events that it fires, may run one of those commands. When none does,
 * `seen` ends up with every event that the steps reach.
 */
const mayCreate = (plan: AppPlan, events: readonly LandofileEventName[], seen: Set<string>): boolean =>
  events.some((event) => {
    if (seen.has(event)) return false;
    seen.add(event);
    return (plan.events?.[event] ?? []).some((entry) => {
      if (typeof entry.step === "object" && isInactiveEventStep(entry.step)) return false;
      const commands = stepFieldValues(plan, event, entry, "lando");
      // A name that only the run knows may be any of them.
      if (commands === undefined) return true;
      const flags = typeof entry.step === "object" && "flags" in entry.step ? (entry.step.flags ?? {}) : {};
      return commands.some((command) => {
        if (builtInEventCommands().isPreview?.(command, flags)) return false;
        if (CREATE_COMMANDS.has(command)) return true;
        const task = command.replace(/^app:/u, "");
        const fires =
          command === "app:stop"
            ? STOP_EVENTS
            : command === "app:destroy"
              ? DESTROY_EVENTS
              : [`pre-${task}` as const, `post-${task}` as const];
        return mayCreate(plan, fires, seen);
      });
    });
  });

export const eventReach = (plan: AppPlan, events: readonly LandofileEventName[]) => {
  const seen = new Set<string>();
  const creates = mayCreate(plan, events, seen);
  const lifecycle = AppLifecycleEventName.literals.filter((event) => creates || seen.has(event));
  const fired = [...new Set([...events, ...lifecycle])];
  // A step in a container of its own gives that container all that the service may use.
  const usesPlan =
    creates ||
    planUsesEphemeralSteps(
      Object.fromEntries(Object.entries(plan.events ?? {}).filter(([event]) => seen.has(event))),
    );
  return { fired, seen, usesPlan, creates };
};
