import type { NormalizedRoute } from "@lando/landofile/route-normalize";
import {
  type AppPlanBase,
  ConfigLintRule,
  type LandoCommandWarning,
  type RoutePlan,
  hostnamePatternsOverlap,
  isWildcardHostname,
} from "@lando/sdk/schema";
import { routerEnabled } from "../config/router-config.ts";
import type { PlannerIssue } from "./resolved-validation.ts";
import { routeExecutionKey, routeSchemes } from "./route-identity.ts";

/** Two wildcard routes of one app that match some of the same requests, with no rule to pick one. */
export interface WildcardRouteTie {
  readonly route: RoutePlan;
  readonly other: RoutePlan;
  readonly scheme: RoutePlan["scheme"];
  readonly pathPrefix: string;
  readonly message: string;
  readonly suggestion: string;
}

const prefixOf = (route: RoutePlan) => route.pathPrefix ?? "/";

const describeRoute = (route: RoutePlan) => `${route.hostname} (service ${route.service})`;

/**
 * Wildcard routes whose requests the router can send either way: same scheme, same path prefix,
 * overlapping hostnames, and a different backend or filters. Every wildcard ranks by path prefix
 * alone, so nothing else separates them. Each pair is reported once, whichever schemes it shares.
 */
export const wildcardRouteTies = (
  plan: Pick<AppPlanBase, "routes" | "router">,
): readonly WildcardRouteTie[] => {
  if (!routerEnabled(plan)) return [];
  const wildcards = plan.routes
    .filter((route) => isWildcardHostname(route.hostname))
    .flatMap((route) => routeSchemes(route.scheme).map((scheme) => ({ ...route, scheme })));
  const pairs = new Map<
    string,
    { readonly route: RoutePlan; readonly other: RoutePlan; readonly schemes: Set<"http" | "https"> }
  >();
  for (const [index, route] of wildcards.entries()) {
    for (const other of wildcards.slice(index + 1)) {
      if (
        route.scheme !== other.scheme ||
        prefixOf(route) !== prefixOf(other) ||
        routeExecutionKey(route) === routeExecutionKey(other) ||
        !hostnamePatternsOverlap(route.hostname, other.hostname)
      )
        continue;
      const key = JSON.stringify([
        prefixOf(route),
        ...[route, other].map(({ service, hostname }) => `${service} ${hostname}`).sort(),
      ]);
      const known = pairs.get(key);
      if (known === undefined) pairs.set(key, { route, other, schemes: new Set([route.scheme]) });
      else known.schemes.add(route.scheme);
    }
  }
  return [...pairs.values()].map(({ route, other, schemes }) => {
    const [first] = schemes;
    const scheme = schemes.size === 2 || first === undefined ? "both" : first;
    return {
      route,
      other,
      scheme,
      pathPrefix: prefixOf(route),
      message: `Routes ${describeRoute(route)} and ${describeRoute(other)} match some of the same hosts, and Lando has no rule that picks one, so either can answer.`,
      suggestion:
        "Change a hostname so the two routes stop overlapping, or give one route a longer path prefix.",
    };
  });
};

/** The same ties as lint warnings, located at the authored route each came from. */
export const wildcardRouteTieIssues = (
  plan: Pick<AppPlanBase, "routes" | "router">,
  authored: ReadonlyMap<string, readonly NormalizedRoute[] | undefined>,
): readonly (PlannerIssue & { readonly severity: "warning" })[] => {
  const locate = (route: RoutePlan) => {
    const source = authored
      .get(route.service)
      ?.find(
        (candidate) =>
          candidate.hostname.toLowerCase() === route.hostname &&
          (candidate.pathPrefix ?? "/") === prefixOf(route) &&
          routeSchemes(candidate.scheme).some((scheme) => routeSchemes(route.scheme).includes(scheme)),
      )?.source;
    return {
      path: source?.path ?? ["services", route.service, "routes"],
      ...(source?.provenance === undefined ? {} : { source: source.provenance }),
    };
  };
  return wildcardRouteTies(plan).map(({ route, other, message, suggestion }) => ({
    rule: ConfigLintRule.LandofileRoute,
    reason: "wildcard-tie",
    severity: "warning",
    ...locate(route),
    message,
    suggestion,
    related: [locate(other)],
  }));
};

/** The same ties as command warnings, for the commands that refresh or start an app. */
export const wildcardRouteTieWarnings = (
  plan: Pick<AppPlanBase, "id" | "routes" | "router">,
): readonly LandoCommandWarning[] =>
  wildcardRouteTies(plan).map(({ route, other, scheme, pathPrefix, message, suggestion }) => ({
    code: "LANDO_ROUTE_WILDCARD_TIE",
    message,
    remediation: suggestion,
    context: {
      app: String(plan.id),
      service: String(route.service),
      hostname: route.hostname,
      otherService: String(other.service),
      otherHostname: other.hostname,
      scheme,
      pathPrefix,
    },
  }));
