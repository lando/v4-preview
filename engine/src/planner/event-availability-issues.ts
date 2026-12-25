import { ConfigLintRule } from "@lando/sdk/schema";
import {
  CONTAINER_UNAVAILABLE_EVENTS,
  containerCmdStepService,
  containerUnavailableAdvice,
} from "../operations/event-step-availability.ts";
import type { ResolvedLandofile } from "./event-set.ts";
import { pathIsBlocked } from "./landofile-scopes.ts";
import { type PlannerIssue, attributePlannerIssue } from "./resolved-validation.ts";

/**
 * Lint warnings for project container steps in events that run while their service is down:
 * `pre-start`, `post-stop`, and `post-destroy`. Lifecycle event steps never start a service.
 */
export const eventContainerAvailabilityIssues = (
  resolution: ResolvedLandofile,
): ReadonlyArray<PlannerIssue & { readonly severity: "warning" }> =>
  CONTAINER_UNAVAILABLE_EVENTS.flatMap((event) =>
    (resolution.landofile.events?.[event] ?? []).flatMap((step, index) => {
      const path = ["events", event, index];
      const service = containerCmdStepService(step, resolution.primaryElection.primary);
      if (service === undefined || pathIsBlocked(resolution.blocked, path)) return [];
      const advice = containerUnavailableAdvice(event, service);
      return [
        {
          ...attributePlannerIssue(resolution.provenance, {
            rule: ConfigLintRule.LandofileEvent,
            reason: "container-step-unavailable",
            path,
            message: `events.${event}[${index}] ${advice.message}`,
            suggestion: advice.suggestion,
          }),
          severity: "warning" as const,
        },
      ];
    }),
  );
