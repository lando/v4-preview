import type { InvocationProgram } from "@lando/landofile/compiled-sites";
import { eventHostChoices } from "@lando/landofile/event-host-data";
import { RESERVED_EVENT_NAMES } from "./event-names.ts";
import type { ResolvedLandofile } from "./event-set.ts";
import { bracketDisabled } from "./event-step-reach.ts";
import { pathIsBlocked } from "./landofile-scopes.ts";
import { type PlannerIssue, attributePlannerIssue } from "./resolved-validation.ts";
import { toolingIssueSource } from "./tooling-provenance.ts";

/**
 * Findings for project event steps that let `event.*` into what the host runs, in every event that can
 * fire. Lint, planning, and `app:trust` all use this one list.
 *
 * A step with a wrong target only fails itself, but these stop the start, because what the user approves
 * is a trust boundary. Stop and destroy still finish: they skip events they cannot plan.
 */
export const eventHostChoiceIssues = (
  { blocked, landofile, provenance, toolingResolution, unavailable }: ResolvedLandofile,
  sites: InvocationProgram,
): readonly PlannerIssue[] => {
  const { tasks } = toolingResolution;
  const events = Object.fromEntries(
    Object.entries(landofile.events ?? {})
      .filter(([event]) => !bracketDisabled(tasks, event))
      .map(([event, steps]) => [event, (steps ?? []).map((step, index) => ({ index, step }))]),
  );
  const isTaskHook = (event: string) => !RESERVED_EVENT_NAMES.has(event);
  // A service type that could not load may add the task, so only a complete list shows that nobody has it.
  const choices = eventHostChoices(
    { tasks, events, isScript: () => unavailable.size === 0, isTaskHook },
    sites,
  );
  return choices
    .filter(({ path }) => !pathIsBlocked(blocked, path))
    .map((choice) => {
      const [section, name, ...rest] = choice.path;
      const source =
        section === "tooling"
          ? toolingIssueSource(toolingResolution.provenance, String(name), rest)
          : undefined;
      return attributePlannerIssue(provenance, {
        rule: "landofile.event",
        reason: "host-choice",
        ...choice,
        ...(source === undefined ? {} : { source }),
      });
    });
};
