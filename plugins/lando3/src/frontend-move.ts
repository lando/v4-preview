import { isLandofileOverride, isMergeDirective, override, reset } from "@lando/sdk/landofile";
import { PUBLIC_ROUTE_FACTS } from "@lando/sdk/schema";
import { equal } from "./layer-delta-values.ts";
import { type V4Wire, asList, hasPlainObjectPrototype, mapping } from "./lowering-contract.ts";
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
  if (isMergeDirective(value))
    return isLandofileOverride(value) ? override(rewriteText(value.value, rewrite)) : value;
  if (!hasPlainObjectPrototype(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, rewriteText(item, rewrite)]));
};

/**
 * The entries that read the URL Lando publishes for `service`, reading `frontend`'s instead. In the settings of
 * another service, `service.url` is that one's own.
 */
export const followUrl = (
  entries: unknown,
  service: string,
  frontend: string,
  { isOther = false }: { readonly isOther?: boolean } = {},
): V4Wire => {
  const named = new RegExp(String.raw`\bservices\.${service}\.(?=(?:${FACTS})\b)`, "gu");
  const quoted = `services["${service}"].`;
  const own = new RegExp(String.raw`(?<!\.)\bservice\.(?=(?:${FACTS})\b)`, "gu");
  const target = `services["${frontend}"].`;
  const rewrite = (text: string) => {
    const moved = text.replaceAll(quoted, target).replace(named, target);
    return isOther ? moved : moved.replace(own, target);
  };
  return Object.fromEntries(
    Object.entries(mapping(entries)).flatMap(([key, value]) => {
      const moved = rewriteText(value, rewrite);
      return equal(moved, value) ? [] : [[key, moved]];
    }),
  );
};

/** The address every recipe gives the service that serves the app. */
export const DEFAULT_HOSTNAME = "{{ app.name }}.{{ proxy.defaultDomain }}";

/** The nginx service that answers HTTP for a service that only runs PHP-FPM. */
const frontendOf = (name: string, services: ReadonlyMap<string, V4Wire>): string | undefined =>
  services.get(name)?.via === "fpm"
    ? [...services].find(
        ([, { type, backend }]) =>
          backend === name && typeof type === "string" && /^nginx(?::|$)/u.test(type),
      )?.[0]
    : undefined;

const isWeb = (route: unknown): boolean =>
  [undefined, 80, 443].some((port) => port === mapping(route).endpoint);

const sameAddress = (left: unknown, right: unknown): boolean => {
  const [one, other] = [mapping(left), mapping(right)];
  return one.hostname === other.hostname && one.pathPrefix === other.pathPrefix;
};

/** Routes to the web port of a PHP-FPM service, sent to the nginx service in front of it. */
export const routesToFrontend = (
  proxy: V4Wire,
  {
    services,
    established,
    onMove,
  }: {
    /** The whole converted app. */
    readonly services: ReadonlyMap<string, V4Wire>;
    /** The Lando 4 files below, whose routes have to follow when this file puts nginx in front. */
    readonly established: Pick<RecipePrefixFacts, "proxy" | "services"> | undefined;
    readonly onMove: (from: string, to: string) => void;
  },
): V4Wire => {
  const moved: Record<string, unknown> = { ...proxy };
  for (const [name, routes] of Object.entries(proxy)) {
    const to = frontendOf(name, services);
    if (to === undefined || !Array.isArray(routes)) continue;
    // Lando 3 sent an address that one service lists twice to the port listed last.
    const last = routes.filter(
      (route: unknown, index) =>
        !routes
          .slice(index + 1)
          .some((later: unknown) => isWeb(later) !== isWeb(route) && sameAddress(later, route)),
    );
    const web = last.filter(isWeb);
    if (web.length === 0) continue;
    const others = last.filter((route: unknown) => !isWeb(route));
    if (others.length > 0) moved[name] = others;
    else delete moved[name];
    const own = asList(moved[to]);
    moved[to] = [...own, ...web.filter((route: unknown) => !own.some((item) => equal(item, route)))];
    onMove(name, to);
  }
  for (const [name, routes] of Object.entries(established?.proxy ?? {})) {
    const to = frontendOf(name, services);
    if (to === undefined || established?.services.get(name)?.via === "fpm" || !Array.isArray(routes))
      continue;
    const web = routes.filter(isWeb);
    if (web.length === 0) continue;
    // An appended list cannot take a route out, so the ones that stay are written again.
    const kept = [...routes.filter((route: unknown) => !isWeb(route)), ...asList(moved[name])];
    moved[name] = kept.length === 0 ? reset() : override(kept);
    moved[to] = [...web, ...asList(moved[to])];
    onMove(name, to);
  }
  return moved;
};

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
  for (const from of new Set([...services.keys(), ...(facts?.services.keys() ?? [])])) {
    // What conversion wrote or removed decides over what the recipe had.
    const { routes, environment } = { ...facts?.services.get(from), ...services.get(from) };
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
  }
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
      ["webroot", ...MOVED]
        // nginx serves /app by itself.
        .filter((key) => key in inherited && !(key === "webroot" && inherited[key] === "/app"))
        .map((key) => [key, inherited[key]]),
    ),
    tasks: movedTasks(service, frontend, facts),
  };
};
