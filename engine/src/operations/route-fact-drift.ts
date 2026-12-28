import { recordedRouteFacts } from "@lando/container-runtime/recorded-route-urls";
import type { AppPlanBase, LandoCommandWarning } from "@lando/sdk/schema";
import { boundRouteFacts, changedRouteFacts } from "../lifecycle/route-url-evidence.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import type { RouteFacts } from "./connection-url.ts";

export const ROUTE_URL_DRIFT_CODE = "LANDO_ROUTE_URL_DRIFT";

/**
 * Services in the applied plan whose recorded environment holds a route fact for a target that no
 * longer matches what the target resolves to now, as happens when the router moves ports without
 * a restart. Each consumer is judged by the facts it binds, and one without recorded evidence is
 * left out: there is nothing to compare. Only targets resolved for this invocation are checked.
 */
export const routeFactDriftWarnings = (
  applied: AppPlanBase,
  current: Readonly<Record<string, RouteFacts>>,
): readonly LandoCommandWarning[] =>
  Object.values(applied.services).flatMap((consumer) =>
    [...boundRouteFacts(consumer)].flatMap(([target, bound]) => {
      const now = Object.hasOwn(current, target) ? current[target] : undefined;
      if (now === undefined) return [];
      const recorded = recordedRouteFacts(consumer, target);
      if (recorded === undefined) return [];
      const changed = changedRouteFacts(bound, recorded, now);
      if (changed.length === 0) return [];
      const reads = changed.map((fact) => `services.${target}.${fact}`);
      return [
        {
          code: ROUTE_URL_DRIFT_CODE,
          message: `${consumer.name}'s recorded environment has ${changed
            .map((fact) => `${recorded[fact]} for services.${target}.${fact}`)
            .join(" and ")}, but it now resolves to ${changed.map((fact) => now[fact]).join(" and ")}.`,
          remediation: `Run \`lando start\` to give ${consumer.name} the current ${reads.join(" and ")}.`,
          context: {
            app: applied.id,
            consumer: consumer.name,
            target,
            recorded: recorded.url,
            current: now.url,
          },
        } satisfies LandoCommandWarning,
      ];
    }),
  );

/** Publishes each drift: the invocation's collector reports one per condition and source. */
export const publishRouteFactDrift = (applied: AppPlanBase, current: Readonly<Record<string, RouteFacts>>) =>
  publishCommandWarnings(routeFactDriftWarnings(applied, current));
