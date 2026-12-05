export { HostEventAppStatus } from "@lando/engine/operations/app-config-result";

import type { HostEventAppStatus } from "@lando/engine/operations/app-config-result";
import { isExcludedFromUserAppDefaults } from "@lando/engine/planner/app-defaults";
import {
  canonicalEventStepKey,
  compileEffectiveEvents,
  hostEventStatusesForApp,
} from "@lando/engine/planner/effective-events";
import { electPrimaryService } from "@lando/engine/planner/primary-service";
import {
  type EventStep,
  LANDO_HOST_EVENT_ENV,
  type LandofileEvents,
  type ServiceName,
  type ValidationIssuePath,
} from "@lando/sdk/schema";
import { ConfigService, PathsService } from "@lando/sdk/services";
import { Effect } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";

export interface HostEventPlanInput {
  readonly name: string;
  readonly root: string;
  readonly services: Readonly<Record<string, object>>;
  readonly primary?: ServiceName | undefined;
  readonly uncertainPaths?: readonly ValidationIssuePath[] | undefined;
  readonly events?: LandofileEvents;
}

const usesDefaultService = (step: EventStep): boolean =>
  typeof step === "string" || (!("command" in step) && (!("service" in step) || step.service === undefined));

export const hostEventStatusesForPlan = Effect.fnUntraced(function* (
  plan: HostEventPlanInput,
): Effect.fn.Return<ReadonlyArray<HostEventAppStatus>, never, ConfigService | PathsService> {
  const paths = yield* PathsService;
  if (
    isExcludedFromUserAppDefaults(plan.name, plan.root, {
      globalAppRoot: paths.globalAppRoot,
      scratchDir: paths.scratchDir,
    })
  ) {
    return [];
  }
  const hostEvents = yield* (yield* ConfigService).get("hostEvents");
  if (hostEvents === undefined) return [];
  const election = electPrimaryService({
    services: Object.keys(plan.services),
    explicit: plan.primary,
    uncertainPaths: plan.uncertainPaths,
  });
  const skipHostEvents = (yield* CliInvocation).env[LANDO_HOST_EVENT_ENV] === "1";
  const statuses = hostEventStatusesForApp(
    compileEffectiveEvents({
      landofile: plan.events === undefined ? {} : { events: plan.events },
      hostEvents,
      services: plan.services,
      primary: election.primary,
      skipHostEvents,
    }),
  );
  if (skipHostEvents || election.status === "settled") return statuses;
  return statuses.filter(({ event, step, status }) => {
    if (usesDefaultService(step)) return false;
    if (status !== "active" || typeof step === "string" || !("service" in step)) return true;
    const { service } = step;
    if (service === undefined || !Object.hasOwn(plan.services, service)) return true;
    // An explicit host step can still match a project step that uses the unknown default.
    const key = canonicalEventStepKey(step, undefined);
    return !(plan.events?.[event] ?? []).some(
      (project) => usesDefaultService(project) && canonicalEventStepKey(project, service) === key,
    );
  });
});

export const renderHostEventStatuses = (statuses: ReadonlyArray<HostEventAppStatus>): ReadonlyArray<string> =>
  statuses.map((entry) => {
    const reason = entry.reason === undefined ? "" : ` (${entry.reason})`;
    return `hostEvents.${entry.event}[${entry.index}]\t${entry.status}${reason}`;
  });
