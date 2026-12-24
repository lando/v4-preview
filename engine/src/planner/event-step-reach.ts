import type { EventStep } from "@lando/sdk/schema";
import type { EffectiveTooling } from "./effective-tooling.ts";
import { RESERVED_EVENT_NAMES } from "./event-names.ts";

/** Whether the step's own condition or loop already decides that it does nothing. */
export const neverRuns = (step: EventStep): boolean => {
  if (typeof step === "string") return false;
  if (step.if === false) return true;
  if (!("for" in step) || step.for === undefined) return false;
  if ("matrix" in step.for && step.for.matrix !== undefined)
    return Object.values(step.for.matrix).some((axis) => axis.length === 0);
  return Array.isArray(step.for) && step.for.length === 0;
};

/** Whether a tooling bracket belongs to a disabled task, so its steps never start. */
export const bracketDisabled = (tasks: EffectiveTooling, event: string): boolean =>
  !RESERVED_EVENT_NAMES.has(event) && tasks[event.replace(/^(?:pre|post)-/u, "")]?.disabled === true;
