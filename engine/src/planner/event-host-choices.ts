import type { InvocationProgram } from "@lando/landofile/compiled-sites";
import {
  type EventHostChoice,
  type EventHostTargets,
  HOST_AS_TEXT,
  HOST_BY_EXPRESSION,
  eventHostChoices,
  eventStepHostSites,
  isInactiveEventStep,
} from "@lando/landofile/host-code";
import { ToolingCompileError } from "@lando/sdk/errors";
import { type AppPlan, type LandoCommandWarning, formatValidationIssuePath } from "@lando/sdk/schema";
import { markInvocationRefusal } from "../tooling/event-errors.ts";
import { effectiveToolingForPlan } from "./effective-tooling.ts";
import { RESERVED_EVENT_NAMES } from "./event-names.ts";
import type { ResolvedLandofile } from "./event-set.ts";
import { bracketDisabled } from "./event-step-reach.ts";
import { invocationAuthorityForPlan } from "./invocation-authority.ts";
import { pathIsBlocked } from "./landofile-scopes.ts";
import { type PlannerIssue, attributePlannerIssue } from "./resolved-validation.ts";

/** The project's own steps of each event, as its host code is judged. `hostEvents` belong to the user. */
export const planEventTargets = (plan: AppPlan): Pick<EventHostTargets, "tasks" | "events"> => ({
  tasks: effectiveToolingForPlan(plan) ?? {},
  events: Object.fromEntries(
    Object.entries(plan.events ?? {}).map(([event, steps]) => [
      event,
      steps.flatMap(({ source, sourceIndex: index, step }) =>
        source === "project" ? [{ index, step }] : [],
      ),
    ]),
  ),
});

/** `eventHostChoices` of the events that can fire. */
export const refusedHostChoices = (
  targets: Pick<EventHostTargets, "tasks" | "events">,
  sites: InvocationProgram,
): readonly EventHostChoice[] =>
  eventHostChoices(targets, sites).filter(({ event }) => !bracketDisabled(targets.tasks, event));

export const planHostChoices = (plan: AppPlan): readonly EventHostChoice[] =>
  refusedHostChoices(planEventTargets(plan), invocationAuthorityForPlan(plan)?.sites ?? []);

const describeHostChoice = ({ path, message }: EventHostChoice): string =>
  `${formatValidationIssuePath(path)}: ${message}`;

/** The refusal of a run that reaches such a step. No `ignoreError` hides it. */
export const hostChoiceError = (choice: EventHostChoice) =>
  markInvocationRefusal(
    new ToolingCompileError({
      message: describeHostChoice(choice),
      tool: "event step",
      remediation: choice.suggestion,
    }),
  );

/** The refusal of a run whose expression picked `:host`, which no approval covers. */
export const hostByExpressionError = (event: string, index: number) =>
  hostChoiceError({
    event,
    index,
    path: ["events", event, index, "service"],
    message: HOST_BY_EXPRESSION,
    suggestion: HOST_AS_TEXT,
  });

export const hostChoiceWarning = (appRoot: string, choice: EventHostChoice): LandoCommandWarning => ({
  code: "LANDO_TRUST_INCOMPLETE",
  message: `Lando didn't approve events.${choice.event}[${choice.index}], and refuses to run it. ${describeHostChoice(choice)}`,
  remediation: `${choice.suggestion} Then run \`lando app:trust\` again.`,
  context: { appRoot, reason: choice.message },
});

const resolutionTargets = ({
  landofile,
  toolingResolution,
}: ResolvedLandofile): Pick<EventHostTargets, "tasks" | "events"> => ({
  tasks: toolingResolution.tasks,
  events: Object.fromEntries(
    Object.entries(landofile.events ?? {}).map(([event, steps]) => [
      event,
      (steps ?? []).map((step, index) => ({ index, step })),
    ]),
  ),
});

/** Lint findings for project steps that let a run choose what the host runs. */
export const eventHostChoiceIssues = (
  resolution: ResolvedLandofile,
  sites: InvocationProgram,
): readonly PlannerIssue[] =>
  choiceIssues(resolution, refusedHostChoices(resolutionTargets(resolution), sites));

/**
 * Planning subset: steps of app lifecycle events, and the task hooks those steps fire.
 *
 * A step with a wrong target only fails itself, but this one stops the start, because what the user
 * approved is a trust boundary. Left to the step, a refusal in `post-start` would be a warning after Lando
 * had already changed the app. Stop and destroy still finish: they skip events they cannot plan.
 */
export const planningHostChoiceIssues = (
  resolution: ResolvedLandofile,
  sites: InvocationProgram,
): readonly PlannerIssue[] => {
  const { tasks, events } = resolutionTargets(resolution);
  const choices = refusedHostChoices({ tasks, events }, sites);
  if (choices.length === 0) return [];
  const targets: EventHostTargets = { tasks, events, scriptIds: new Set(), outsideFiles: new Map() };
  const reached = new Set(
    Object.entries(events)
      .filter(([event]) => RESERVED_EVENT_NAMES.has(event))
      .flatMap(([, steps]) => steps)
      .flatMap(({ step }) => (isInactiveEventStep(step) ? [] : eventStepHostSites(step, targets)))
      .flatMap((site) => (site.kind === "event" ? [`${site.event}:${site.index}`] : [])),
  );
  return choiceIssues(
    resolution,
    choices.filter(({ event, index }) => RESERVED_EVENT_NAMES.has(event) || reached.has(`${event}:${index}`)),
  );
};

const choiceIssues = (
  { blocked, provenance }: ResolvedLandofile,
  choices: readonly EventHostChoice[],
): readonly PlannerIssue[] =>
  choices
    .filter(({ path }) => !pathIsBlocked(blocked, path))
    .map(({ path, message, suggestion }) =>
      attributePlannerIssue(provenance, {
        rule: "landofile.event",
        reason: "host-choice",
        path,
        message,
        suggestion,
      }),
    );
