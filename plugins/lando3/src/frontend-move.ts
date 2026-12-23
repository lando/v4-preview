import { reset } from "@lando/sdk/landofile";
import { PUBLIC_ROUTE_FACTS } from "@lando/sdk/schema";
import { equal } from "./layer-delta-values.ts";
import { type V4Wire, hasPlainObjectPrototype, mapping } from "./lowering-contract.ts";
import type { RecipePrefixFacts } from "./recipe-prefix-facts.ts";

/** Settings only the service that answers HTTP can use, so they follow the frontend. */
const MOVED = ["routes", "uploadDirs"] as const;
const REMOVED = [...MOVED, "allowOverride", "port"] as const;

const FACTS = PUBLIC_ROUTE_FACTS.join("|");

const movedTasks = (service: string, frontend: string, facts: RecipePrefixFacts | undefined): V4Wire =>
  Object.fromEntries(
    [...(facts?.tasks ?? [])].flatMap(([name, task]) => {
      const moved = followUrl(task, service, frontend);
      return Object.keys(moved).length === 0 ? [] : [[name, moved]];
    }),
  );

const rewriteText = (value: unknown, rewrite: (text: string) => string): unknown => {
  if (typeof value === "string") return rewrite(value);
  if (Array.isArray(value)) return value.map((item: unknown) => rewriteText(item, rewrite));
  if (!hasPlainObjectPrototype(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, rewriteText(item, rewrite)]));
};

/** The entries that read the URL Lando publishes for `service`, reading `frontend`'s instead. */
export const followUrl = (entries: unknown, service: string, frontend: string): V4Wire => {
  const named = new RegExp(String.raw`\bservices\.${service}\.(?=(?:${FACTS})\b)`, "gu");
  const quoted = `services["${service}"].`;
  const own = new RegExp(String.raw`(?<!\.)\bservice\.(?=(?:${FACTS})\b)`, "gu");
  const target = `services["${frontend}"].`;
  const rewrite = (text: string) =>
    text.replaceAll(quoted, target).replace(named, target).replace(own, target);
  return Object.fromEntries(
    Object.entries(mapping(entries)).flatMap(([key, value]) => {
      const moved = rewriteText(value, rewrite);
      return equal(moved, value) ? [] : [[key, moved]];
    }),
  );
};

/** The address every recipe gives the service that serves the app. */
const DEFAULT_HOSTNAME = "{{ app.name }}.{{ proxy.defaultDomain }}";

export interface MovedRoute {
  /** The service that no longer answers the app's default address, and the one that does. */
  readonly from: string;
  readonly to: string;
  readonly environment: V4Wire;
  readonly tasks: V4Wire;
}

/**
 * Lando 3 let two services share a hostname, so an app could put Varnish on its default address while the
 * recipe still routed it to the web service. In Lando 4 one service has it: the one the author named.
 */
export const movedDefaultRoute = (
  proxy: V4Wire,
  appSlug: string,
  facts: RecipePrefixFacts | undefined,
  /** The converted services, which can hold a route that already moved to a generated nginx service. */
  services: ReadonlyMap<string, V4Wire>,
): MovedRoute | undefined => {
  const holders = Object.entries(proxy).flatMap(([name, routes]) =>
    Array.isArray(routes) &&
    routes.some((route: unknown) => {
      const { hostname, pathPrefix } = mapping(route);
      return hostname === `${appSlug}.lndo.site` && pathPrefix === undefined;
    })
      ? [name]
      : [],
  );
  const [to] = holders;
  if (to === undefined || holders.length > 1) return undefined;
  for (const [from, { routes, environment }] of [...services, ...(facts?.services ?? [])])
    if (
      from !== to &&
      Array.isArray(routes) &&
      routes.length === 1 &&
      mapping(routes[0]).hostname === DEFAULT_HOSTNAME
    )
      return {
        from,
        to,
        environment: followUrl(environment, from, to),
        tasks: movedTasks(from, to, facts),
      };
  return undefined;
};

/**
 * What else changes when a PHP service that the recipe serves with Apache moves behind a new nginx
 * service. The recipe's route, and everything that reads its URL, has to move with it.
 */
export const moveToFrontend = (
  service: string,
  frontend: string,
  facts: RecipePrefixFacts | undefined,
): {
  readonly removed: V4Wire;
  readonly service: V4Wire;
  readonly frontend: V4Wire;
  readonly tasks: V4Wire;
} => {
  const inherited = facts?.services.get(service) ?? {};
  const environment = followUrl(inherited.environment, service, frontend);
  return {
    removed: Object.fromEntries(REMOVED.filter((key) => key in inherited).map((key) => [key, reset()])),
    service: Object.keys(environment).length === 0 ? {} : { environment },
    frontend: Object.fromEntries(
      ["webroot", ...MOVED].filter((key) => key in inherited).map((key) => [key, inherited[key]]),
    ),
    tasks: movedTasks(service, frontend, facts),
  };
};
