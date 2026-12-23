import { routeMatchKey } from "@lando/sdk/landofile";
import { ROUTE_PRIORITY_HTTPS_UPGRADE, type RoutePlan } from "@lando/sdk/schema";

import { entryPointsYaml } from "./entrypoints.ts";
import { quoteTraefikScalar, traefikMappingKeyText } from "./template-text.ts";

/** Environment variable on the Traefik container carrying the advertised HTTPS port. */
export const PUBLISHED_HTTPS_PORT_ENV = "LANDO_PUBLISHED_HTTPS_PORT";

/** Go text/template action evaluated by Traefik's file provider to read the published HTTPS port. */
export const HTTPS_UPGRADE_PORT_ACTION = "{{ env `LANDO_PUBLISHED_HTTPS_PORT` }}";

export const HTTPS_UPGRADE_SERVICE = "noop@internal";

export const httpsUpgradeMiddlewareName = (namespace: string): string => `${namespace}https-upgrade`;

export const httpsUpgradeRouterName = (namespace: string, index: number): string =>
  `${namespace}${index}-upgrade`;

const httpMatchKey = (route: RoutePlan): string => routeMatchKey({ ...route, scheme: "http" });

/**
 * Indexes of routes that answer HTTPS while their owner publishes no HTTP route
 * for the same hostname and path prefix.
 */
export const httpsUpgradeIndexes = (routes: ReadonlyArray<RoutePlan>): ReadonlyArray<number> => {
  const httpKeys = new Set(routes.filter((route) => route.scheme !== "https").map(httpMatchKey));
  return routes.flatMap((route, index) =>
    route.scheme === "https" && !httpKeys.has(httpMatchKey(route)) ? [index] : [],
  );
};

export const renderHttpsUpgradeRouters = (
  routes: ReadonlyArray<RoutePlan>,
  namespace: string,
  ruleScalar: (route: RoutePlan) => string,
): ReadonlyArray<string> =>
  httpsUpgradeIndexes(routes).flatMap((index) => {
    const route = routes[index];
    if (route === undefined) return [];
    return [
      `    ${traefikMappingKeyText(httpsUpgradeRouterName(namespace, index), "    ")}:`,
      `      rule: ${ruleScalar(route)}`,
      `      entryPoints: ${entryPointsYaml("http")}`,
      // Priority 2 sits above the diagnostic fallback (1) and below every planned
      // app route (minimum 3), so an upgrade only answers requests that would
      // otherwise hit the no-route page.
      `      priority: ${ROUTE_PRIORITY_HTTPS_UPGRADE}`,
      `      service: ${HTTPS_UPGRADE_SERVICE}`,
      "      middlewares:",
      `        - ${quoteTraefikScalar(httpsUpgradeMiddlewareName(namespace))}`,
    ];
  });

/**
 * Constant middleware line reading the published HTTPS port from Traefik's container
 * environment via Go templating. Never passed through `quoteTraefikScalar` so the
 * action stays live for Traefik's file provider; uses backticks inside the Go action
 * because YAML-escaped quotes cause Traefik to reject the file.
 */
export const renderHttpsUpgradeMiddleware = (
  routes: ReadonlyArray<RoutePlan>,
  namespace: string,
): ReadonlyArray<string> => {
  if (httpsUpgradeIndexes(routes).length === 0) return [];
  const key = traefikMappingKeyText(httpsUpgradeMiddlewareName(namespace), "    ", "quoted");
  return [`    ${key}: {"redirectScheme":{"scheme":"https","port":"${HTTPS_UPGRADE_PORT_ACTION}"}}`];
};
