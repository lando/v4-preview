import { routeMatchKey } from "@lando/sdk/landofile";
import { ROUTE_PRIORITY_HTTPS_UPGRADE, type RoutePlan } from "@lando/sdk/schema";

import { ENTRYPOINTS } from "./entrypoints.ts";

/** Environment variable on the Traefik container carrying the advertised HTTPS port. */
export const PUBLISHED_HTTPS_PORT_ENV = "LANDO_PUBLISHED_HTTPS_PORT";

/** Go text/template action evaluated by Traefik's file provider to read the published HTTPS port. */
export const HTTPS_UPGRADE_PORT_ACTION = "{{ env `LANDO_PUBLISHED_HTTPS_PORT` }}";

const httpsUpgradePort = Symbol();
export type HttpsUpgradePort = typeof httpsUpgradePort;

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

export const httpsUpgradeConfig = (
  routes: ReadonlyArray<RoutePlan>,
  namespace: string,
  rule: (route: RoutePlan) => string,
) => {
  const indexes = httpsUpgradeIndexes(routes);
  const middleware = httpsUpgradeMiddlewareName(namespace);
  const redirect = { redirectScheme: { scheme: "https", port: httpsUpgradePort } } as const;
  return {
    routers: Object.fromEntries(
      indexes.flatMap((index) => {
        const route = routes[index];
        return route === undefined
          ? []
          : [
              [
                httpsUpgradeRouterName(namespace, index),
                {
                  rule: rule(route),
                  entryPoints: ENTRYPOINTS.http,
                  priority: ROUTE_PRIORITY_HTTPS_UPGRADE,
                  service: HTTPS_UPGRADE_SERVICE,
                  middlewares: [middleware],
                },
              ] as const,
            ];
      }),
    ),
    middlewares: indexes.length === 0 ? {} : { [middleware]: redirect },
  } as const;
};
