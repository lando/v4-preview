import { RouteInputError } from "@lando/sdk/errors";
import { routeMatchKey } from "@lando/sdk/landofile";
import {
  ROUTE_PATH_WEIGHT_CAP,
  ROUTE_PRIORITY_EXACT_BASE,
  ROUTE_PRIORITY_WILDCARD_BASE,
  type RouteFilter,
  type RoutePlan,
  type ValidationIssuePath,
  formatValidationIssuePath,
  isWildcardHostname,
} from "@lando/sdk/schema";
import { Effect } from "effect";

export interface RouteSource {
  readonly path: ValidationIssuePath;
  readonly file?: string;
}

const routeLocation = (source: RouteSource): string => {
  const coordinate = formatValidationIssuePath(source.path);
  return source.file === undefined ? coordinate : `${source.file}:${coordinate}`;
};

const filterSemantics = (filter: RouteFilter): readonly unknown[] => {
  switch (filter.kind) {
    case "stripPrefix":
    case "addPrefix":
      return [filter.kind, filter.prefix];
    case "requestHeader":
    case "responseHeader":
      return [filter.kind, filter.header.toLowerCase(), filter.value];
    case "redirect":
      return [filter.kind, filter.to, filter.permanent ?? false];
    default:
      return filter satisfies never;
  }
};

export const routeExecutionKey = (route: RoutePlan): string =>
  JSON.stringify([
    route.backend.service,
    route.backend.protocol,
    route.backend.port,
    route.backend.host,
    route.backend.tls === undefined ? undefined : [route.backend.tls.caId, route.backend.tls.serverName],
    (route.filters ?? []).map(filterSemantics),
  ]);

/**
 * The schemes one route publishes, HTTPS when it names none. `both` is an authoring shortcut for two
 * independent plans; the planner never recombines them, because each half may select a different
 * listener (plain or the generated TLS listener).
 */
export const routeSchemes = (scheme: RoutePlan["scheme"] | undefined): readonly ("http" | "https")[] =>
  scheme === "both" ? ["http", "https"] : [scheme ?? "https"];

/** One accumulator per plan; indexes remain stable for ServicePlan route references. */
export const makeRouteAccumulator = () => {
  const routes: RoutePlan[] = [];
  const matches = new Map<
    string,
    { readonly index: number; readonly semantics: string; readonly source: RouteSource }
  >();
  return {
    routes,
    add: Effect.fnUntraced(function* (
      route: RoutePlan,
      source: RouteSource,
    ): Effect.fn.Return<readonly { readonly index: number }[], RouteInputError> {
      const execution = routeExecutionKey(route);
      const refs: { readonly index: number }[] = [];
      const uncovered: ("http" | "https")[] = [];
      for (const scheme of routeSchemes(route.scheme)) {
        // The router owns one listener per scheme. :port selects a backend, not a listener.
        const key = routeMatchKey({ ...route, scheme });
        const existing = matches.get(key);
        if (existing === undefined) {
          uncovered.push(scheme);
        } else if (existing.semantics === execution) {
          if (!refs.some((ref) => ref.index === existing.index)) refs.push({ index: existing.index });
        } else {
          return yield* Effect.fail(
            new RouteInputError({
              path: source.path,
              ...(source.file === undefined ? {} : { file: source.file }),
              otherPath: existing.source.path,
              ...(existing.source.file === undefined ? {} : { otherFile: existing.source.file }),
              message: `Route ${formatValidationIssuePath(source.path)} conflicts with ${routeLocation(existing.source)} for ${scheme}://${route.hostname}${route.pathPrefix ?? "/"}: backend or ordered filters differ.`,
              remediation:
                "Use distinct hosts, schemes or path prefixes, or make the backend and ordered filters equivalent. The shorthand port selects the backend endpoint, not a listener.",
            }),
          );
        }
      }
      const scheme = uncovered.length === 2 ? "both" : uncovered[0];
      if (scheme !== undefined) {
        const index = routes.length;
        routes.push({ ...route, hostname: route.hostname.toLowerCase(), scheme });
        for (const protocol of uncovered) {
          matches.set(routeMatchKey({ ...route, scheme: protocol }), {
            index,
            semantics: execution,
            source,
          });
        }
        refs.push({ index });
      }
      return refs;
    }),
  };
};

/**
 * Rank from the route alone: exact hostnames occupy the band above every wildcard
 * hostname, and a longer path prefix widens the priority inside its own band. A
 * plan ranked in isolation therefore composes correctly once a router merges every
 * running app into one table. Equally specific routes share a priority, because
 * Lando assigns no hostname ownership between apps. A path prefix longer than the
 * cap shares the top of its band rather than crossing into the band above.
 */
export const routePriority = (route: RoutePlan): number =>
  (isWildcardHostname(route.hostname) ? ROUTE_PRIORITY_WILDCARD_BASE : ROUTE_PRIORITY_EXACT_BASE) +
  Math.min((route.pathPrefix ?? "/").length, ROUTE_PATH_WEIGHT_CAP);

/** Stamps every route with its intrinsic rank, preserving accumulator indexes. */
export const prioritizeRoutes = (routes: readonly RoutePlan[]): readonly RoutePlan[] =>
  routes.map((route) => ({ ...route, priority: routePriority(route) }));
