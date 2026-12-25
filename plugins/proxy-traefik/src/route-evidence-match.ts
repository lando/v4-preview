import { isDeepStrictEqual } from "node:util";

import { type AppRouteOwner, ROUTE_PRIORITY_HTTPS_UPGRADE, type RoutePlan } from "@lando/sdk/schema";
import { Option, Schema } from "effect";

import { ENTRYPOINTS } from "./entrypoints.ts";
import {
  HTTPS_UPGRADE_SERVICE,
  httpsUpgradeMiddlewareName,
  httpsUpgradeRouterName,
} from "./https-upgrade.ts";
import { routeBackendUrl, routeMiddlewareConfig } from "./route-provider-config.ts";
import { routeNamespace, routeRule } from "./routing.ts";

// Traefik v3.8 pkg/api/handler.go and pkg/config/runtime/runtime_http.go.
// Decode only the HTTP graph. Never retain or report raw configuration/errors.
const RawData = Schema.Struct({
  routers: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown)),
  services: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown)),
  middlewares: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
const RuntimeStatus = {
  status: Schema.String,
  error: Schema.optionalKey(Schema.Array(Schema.String)),
};
const Router = Schema.Struct({
  ...RuntimeStatus,
  rule: Schema.String,
  service: Schema.String,
  priority: Schema.Number,
  entryPoints: Schema.Array(Schema.String),
  using: Schema.Array(Schema.String),
  tls: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  middlewares: Schema.optionalKey(Schema.Array(Schema.String)),
});
const Service = Schema.Struct({
  ...RuntimeStatus,
  loadBalancer: Schema.Struct({
    servers: Schema.Array(Schema.Struct({ url: Schema.String })),
    passHostHeader: Schema.optionalKey(Schema.Boolean),
    serversTransport: Schema.optionalKey(Schema.String),
  }),
});
const Middleware = Schema.Record(Schema.String, Schema.Unknown);

export const decodeRouteSnapshot = Schema.decodeUnknownOption(Schema.fromJsonString(RawData));
export type RouteSnapshot = typeof RawData.Type;

// Normalize only documented provider defaults, never arbitrary extra behavior.
const effectiveMiddleware = (config: Readonly<Record<string, unknown>>) => {
  const strip = Schema.decodeUnknownOption(
    Schema.Struct({
      prefixes: Schema.Array(Schema.String),
      forceSlash: Schema.optionalKey(Schema.Boolean),
    }),
    { onExcessProperty: "error" },
  )(config.stripPrefix);
  if (Option.isSome(strip)) return { ...config, stripPrefix: { forceSlash: true, ...strip.value } };
  const redirect = Schema.decodeUnknownOption(
    Schema.Struct({
      regex: Schema.String,
      replacement: Schema.String,
      permanent: Schema.optionalKey(Schema.Boolean),
    }),
    { onExcessProperty: "error" },
  )(config.redirectRegex);
  if (Option.isSome(redirect)) return { ...config, redirectRegex: { permanent: false, ...redirect.value } };
  return config;
};

const reference = (name: string): string => (name.endsWith("@file") ? name : `${name}@file`);

export const matchesLiveRoute = (
  snapshot: RouteSnapshot,
  owner: AppRouteOwner,
  requested: {
    readonly route: RoutePlan;
    readonly scheme: "http" | "https";
    /** Exact `name@file` transport reference the route requires, if any. */
    readonly serversTransport?: string | undefined;
  },
): boolean | undefined => {
  const { route, scheme } = requested;
  const namespace = routeNamespace(owner);
  const matches = Object.entries(snapshot.routers).map(([name, rawRouter]) => {
    if (!name.startsWith(namespace) || !name.endsWith(`-${scheme}@file`)) return false;
    const index = name.slice(namespace.length, -`-${scheme}@file`.length);
    if (!/^\d+$/.test(index)) return false;
    const router = Option.getOrUndefined(Schema.decodeUnknownOption(Router)(rawRouter));
    if (router === undefined) return undefined;
    const serviceName = `${namespace}${index}`;
    const entryPoints = [...ENTRYPOINTS[scheme]];
    if (
      router.status !== "enabled" ||
      (router.error?.length ?? 0) !== 0 ||
      router.rule !== routeRule(route) ||
      router.priority !== route.priority ||
      reference(router.service) !== `${serviceName}@file` ||
      !isDeepStrictEqual(router.entryPoints, entryPoints) ||
      !isDeepStrictEqual(router.using, entryPoints) ||
      (scheme === "https") !== (router.tls !== undefined && router.tls !== null)
    )
      return false;
    const service = Option.getOrUndefined(
      Schema.decodeUnknownOption(Service)(snapshot.services?.[`${serviceName}@file`]),
    );
    if (service === undefined) return undefined;
    const backend = routeBackendUrl(route, owner.id);
    if (
      service.status !== "enabled" ||
      (service.error?.length ?? 0) !== 0 ||
      // Generated load balancers pass the browser Host through explicitly.
      service.loadBalancer.passHostHeader !== true ||
      // A missing, stale, or unexpected transport reference is not our graph.
      service.loadBalancer.serversTransport !== requested.serversTransport ||
      !isDeepStrictEqual(service.loadBalancer.servers, [{ url: backend }])
    )
      return false;
    const filters = route.filters ?? [];
    const middlewareNames = filters.map(
      (filter, filterIndex) => `${serviceName}-f${filterIndex}-${filter.kind}@file`,
    );
    if (!isDeepStrictEqual((router.middlewares ?? []).map(reference), middlewareNames)) return false;
    return filters.every((filter, filterIndex) => {
      const middlewareName = middlewareNames[filterIndex];
      if (middlewareName === undefined) return false;
      const decoded = Option.getOrUndefined(
        Schema.decodeUnknownOption(Middleware)(snapshot.middlewares?.[middlewareName]),
      );
      if (decoded === undefined) return false;
      const { status, error, usedBy: _usedBy, ...config } = decoded;
      return (
        status === "enabled" &&
        (error === undefined || isDeepStrictEqual(error, [])) &&
        isDeepStrictEqual(effectiveMiddleware(config), effectiveMiddleware(routeMiddlewareConfig(filter)))
      );
    });
  });
  return matches.includes(true) ? true : matches.includes(undefined) ? undefined : false;
};

export const matchesLiveUpgrade = (
  snapshot: RouteSnapshot,
  owner: AppRouteOwner,
  requested: {
    readonly route: RoutePlan;
    readonly index: number;
    readonly httpsPort: number;
  },
): boolean => {
  const namespace = routeNamespace(owner);
  const routerName = `${httpsUpgradeRouterName(namespace, requested.index)}@file`;
  const rawRouter = snapshot.routers[routerName];
  if (rawRouter === undefined) return false;
  const router = Option.getOrUndefined(Schema.decodeUnknownOption(Router)(rawRouter));
  if (router === undefined) return false;
  const entryPoints = [...ENTRYPOINTS.http];
  const middlewareName = `${httpsUpgradeMiddlewareName(namespace)}@file`;
  if (
    router.status !== "enabled" ||
    (router.error?.length ?? 0) !== 0 ||
    router.rule !== routeRule(requested.route) ||
    router.priority !== ROUTE_PRIORITY_HTTPS_UPGRADE ||
    router.service !== HTTPS_UPGRADE_SERVICE ||
    !isDeepStrictEqual(router.entryPoints, entryPoints) ||
    !isDeepStrictEqual(router.using, entryPoints) ||
    router.tls !== undefined ||
    !isDeepStrictEqual((router.middlewares ?? []).map(reference), [middlewareName])
  ) {
    return false;
  }
  const decoded = Option.getOrUndefined(
    Schema.decodeUnknownOption(Middleware)(snapshot.middlewares?.[middlewareName]),
  );
  if (decoded === undefined) return false;
  const { status, error, usedBy: _usedBy, ...config } = decoded;
  return (
    status === "enabled" &&
    (error === undefined || isDeepStrictEqual(error, [])) &&
    isDeepStrictEqual(config, {
      redirectScheme: { scheme: "https", port: String(requested.httpsPort) },
    })
  );
};
