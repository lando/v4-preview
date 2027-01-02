import {
  isLandofileOverride,
  isLegacyTagged,
  mergeLandofiles,
  parseRouteHostname,
  routeMatchKey,
} from "@lando/sdk/landofile";
import { EndpointInput, type RouteFilter, type RouteObjectInput, ServiceConfig } from "@lando/sdk/schema";
import { Result, Schema } from "effect";
import { CATALOG, catalogTypeId, resolveCatalogType } from "./catalog.ts";
import type { ClaimReporter } from "./claims.ts";
import type { Lando3Path, Lando3TranslatorPorts } from "./contract.ts";
import { LANDO3_DEFAULT_PORT, numericPort } from "./lower-listen-port.ts";
import { type V4Wire, asList, hasPlainObjectPrototype } from "./lowering-contract.ts";
import { type Report, lowerText } from "./lowering-report.ts";
import { mapping } from "./recipe-layer-choices.ts";

const expression = (text: string) => text.includes("{{") || text.includes("${");
type RouteWire = typeof RouteObjectInput.Encoded;

const parseRoute = (value: unknown): RouteWire | undefined => {
  if (isLegacyTagged(value)) return undefined;
  const object = hasPlainObjectPrototype(value) ? value : undefined;
  const text = typeof value === "string" ? value : object?.hostname;
  if (typeof text !== "string" || /[\s?#]/.test(text) || text.includes("://") || expression(text))
    return undefined;
  const slash = text.indexOf("/");
  const authority = slash < 0 ? text : text.slice(0, slash);
  const colon = authority.indexOf(":");
  const hostname = colon < 0 ? authority : authority.slice(0, colon);
  if (Result.isFailure(parseRouteHostname(hostname))) return undefined;
  const port = object?.port !== undefined ? object.port : colon < 0 ? undefined : authority.slice(colon + 1);
  if (
    port !== undefined &&
    ((typeof port !== "number" && typeof port !== "string") ||
      (typeof port === "string" && !/^[0-9]+$/.test(port)) ||
      !Number.isInteger(Number(port)) ||
      Number(port) < 1 ||
      Number(port) > 65535)
  )
    return undefined;
  const pathname = object?.pathname !== undefined ? object.pathname : slash < 0 ? "" : text.slice(slash);
  if (typeof pathname !== "string" || expression(pathname) || /[\s?#]/.test(pathname)) return undefined;
  const prefix = `/${pathname.replace(/^\/+|\/+$/g, "")}`;
  return {
    hostname,
    scheme: "both",
    ...(port === undefined ? {} : { endpoint: Number(port) }),
    ...(prefix === "/" ? {} : { pathPrefix: prefix, filters: [{ kind: "stripPrefix", prefix }] }),
  };
};

/** The container ports a service's routes name. `undefined` is a route that names none. */
export const routedPorts = (
  legacy: unknown,
  established: readonly unknown[],
): ReadonlySet<number | undefined> =>
  new Set(
    [
      ...(Array.isArray(legacy) ? legacy.flatMap((entry: unknown) => parseRoute(entry) ?? []) : []),
      ...established.flatMap((routes) => (Array.isArray(routes) ? routes : [])),
    ].map((route: unknown) => numericPort(mapping(route).endpoint)),
  );

interface Middleware {
  readonly value: unknown;
  readonly path: Lando3Path;
}
interface RouteGroup {
  readonly route: RouteWire;
  readonly middlewares: Map<string | symbol, Middleware>;
}

type HeaderFilter = Extract<RouteFilter, { readonly header: string }> & { readonly name: string };

const lowerMiddleware = (
  { value, path }: Middleware,
  { cursor, report }: ClaimReporter,
): HeaderFilter | undefined => {
  const entry = hasPlainObjectPrototype(value) && !isLegacyTagged(value) ? value : {};
  const { name, key, value: raw } = entry;
  const match =
    typeof key === "string" ? /^headers\.custom(request|response)headers\.([A-Za-z0-9-]+)$/i.exec(key) : null;
  const header = match?.[2];
  if (
    typeof name !== "string" ||
    name.length === 0 ||
    expression(name) ||
    header === undefined ||
    (typeof raw !== "string" && typeof raw !== "number" && typeof raw !== "boolean")
  ) {
    report(
      "dropped",
      path,
      `Route middleware "${typeof name === "string" ? name : "unnamed"}" (${typeof key === "string" ? key : "missing key"}) has no Lando 4 route filter.`,
      "Configure the middleware's behavior manually in a Lando 4 route filter or in the application.",
    );
    return undefined;
  }
  cursor.take([...path, "name"]);
  cursor.take([...path, "key"]);
  cursor.take([...path, "value"]);
  const text = lowerText(String(raw), [...path, "value"], report);
  if (typeof text !== "string") return undefined;
  return {
    kind: match?.[1]?.toLowerCase() === "request" ? "requestHeader" : "responseHeader",
    name,
    header,
    value: text,
  };
};

// A Lando 3 address covers both schemes. Lando 4 matches by host and path, even if the port changes.
const addressOf = ({ hostname, pathPrefix }: V4Wire) =>
  typeof hostname === "string"
    ? routeMatchKey({ hostname, ...(typeof pathPrefix === "string" ? { pathPrefix } : {}) })
    : undefined;

const emitRoutes = (group: RouteGroup, reporting: ClaimReporter, below: unknown): readonly RouteWire[] => {
  if (group.middlewares.size === 0) return [group.route];
  const plain: RouteFilter[] = [...(group.route.filters ?? [])];
  const secured: RouteFilter[] = [];
  // Earlier converted files may already use this middleware name on the same address.
  const inherited = new Map<string, string>();
  const headerKey = (kind: unknown, header: string) => `${kind}:${header.toLowerCase()}`;
  const address = addressOf(group.route);
  for (const earlier of asList(below)) {
    if (addressOf(mapping(earlier)) !== address) continue;
    const { filters } = mapping(earlier);
    for (const raw of asList(filters)) {
      const { name, kind, header } = mapping(raw);
      if (typeof name === "string" && typeof header === "string")
        inherited.set(name, headerKey(kind, header));
    }
  }
  const names = new Set<string>();
  for (const middleware of group.middlewares.values()) {
    const filter = lowerMiddleware(middleware, reporting);
    if (filter === undefined) continue;
    // Lando 4 merges filters by name. Lando 3 let one name set several headers.
    let { name } = filter;
    const key = headerKey(filter.kind, filter.header);
    while (names.has(name) || (inherited.has(name) && inherited.get(name) !== key))
      name += `-${filter.kind}-${filter.header}`;
    names.add(name);
    (filter.name.endsWith("-secured") ? secured : plain).push({ ...filter, name });
  }
  if (secured.length > 0)
    return [
      { ...group.route, scheme: "http", filters: plain },
      { ...group.route, scheme: "https", filters: [...plain, ...secured] },
    ];
  return [{ ...group.route, ...(plain.length === 0 ? {} : { filters: plain }) }];
};

interface LoweredProxy {
  /** Top-level keys the authored switch becomes. */
  readonly fragment: V4Wire;
  /** The routes of each service, by its Lando 3 name. */
  readonly routes: V4Wire;
}

export const lowerProxy = (
  value: unknown,
  reporting: ClaimReporter,
  unroutableAt: (service: string) => UnroutablePort | undefined,
  routesBelow: (service: string) => unknown,
): LoweredProxy => {
  const { cursor, report } = reporting;
  cursor.take(["proxy"]);
  if (value === undefined) return { fragment: {}, routes: {} };
  const toggle = typeof value === "string" ? value.toLowerCase() : value;
  if (toggle === false || toggle === "off") {
    report(
      "rewritten",
      ["proxy"],
      "Lando 4 keeps services and host ports but skips the shared router.",
      "Review router.enabled: false in the generated Landofile.",
    );
    return { fragment: { router: { enabled: false } }, routes: {} };
  }
  if (toggle === true || toggle === "on") {
    report(
      "dropped",
      ["proxy"],
      "Lando 4 enables the router by default.",
      "No router setting is needed; configure routes under services.<name>.routes.",
    );
    return { fragment: {}, routes: {} };
  }
  if (!hasPlainObjectPrototype(value) || isLegacyTagged(value)) {
    report(
      "unsupported",
      ["proxy"],
      "proxy must map services to route lists, or be an ON/OFF router switch.",
      "Inline the proxy mapping or choose ON or OFF before converting.",
    );
    return { fragment: {}, routes: {} };
  }
  const lowered = new Map<string, readonly RouteWire[]>();
  for (const [service, entries] of Object.entries(value)) {
    cursor.take(["proxy", service]);
    if (!Array.isArray(entries)) {
      report(
        "unsupported",
        ["proxy", service],
        "A service's proxy routes must be a list.",
        "Rewrite this service's proxy value as a list of routes.",
      );
      continue;
    }
    const groups: RouteGroup[] = [];
    const objects = new Map<string, RouteGroup>();
    entries.forEach((entry: unknown, index) => {
      const path = ["proxy", service, index];
      const route = parseRoute(entry);
      if (route === undefined) {
        report(
          "unsupported",
          path,
          "This route cannot become a literal hostname, optional port and path prefix.",
          "Use hostname[:port][/path] or an inline route object, a port from 1 through 65535, and no {{ or ${ expressions.",
        );
        return;
      }
      const unroutable = unroutableAt(service);
      if (unroutable !== undefined && route.endpoint === unroutable.port) {
        report(
          "dropped",
          path,
          unroutable.speaksHttp
            ? `Lando 4 can't route ${route.hostname}:${route.endpoint} to ${service}, because it can't read the ports ${service} publishes.`
            : `The route ${route.hostname}:${route.endpoint} never worked: Lando 3 routes carried HTTP, and ${service} does not speak HTTP on port ${route.endpoint}.`,
          `To reach ${service} from your computer, publish its port under services.${service}.ports; lando info shows the address.`,
        );
        return;
      }
      cursor.take(path);
      report(
        "rewritten",
        path,
        "The route now explicitly serves HTTP and HTTPS and strips any matched path prefix.",
        "Review the route endpoint, path prefix and filters before starting the app.",
      );
      const identity = JSON.stringify([addressOf(route), route.endpoint]);
      const object = hasPlainObjectPrototype(entry) ? entry : undefined;
      const existing = objects.get(identity);
      const group = existing ?? { route, middlewares: new Map<string | symbol, Middleware>() };
      if (existing === undefined) {
        groups.push(group);
        objects.set(identity, group);
      }
      if (object === undefined) return;
      cursor.take([...path, "hostname"]);
      cursor.take([...path, "port"]);
      cursor.take([...path, "pathname"]);
      cursor.take([...path, "middlewares"]);
      if (object.middlewares === undefined) return;
      if (!Array.isArray(object.middlewares)) {
        report(
          "dropped",
          [...path, "middlewares"],
          'Route middleware "unnamed" must be supplied as a list.',
          "Configure the middleware manually as Lando 4 route filters.",
        );
        return;
      }
      object.middlewares.forEach((middleware: unknown, middlewareIndex) => {
        const { name, key: setting } = mapping(middleware);
        const key =
          typeof name === "string" && typeof setting === "string"
            ? JSON.stringify([name, setting.toLowerCase()])
            : Symbol();
        const previous = group.middlewares.get(key);
        if (previous !== undefined) {
          for (const field of ["name", "key", "value"]) cursor.mapTo([...previous.path, field]);
        }
        group.middlewares.set(key, {
          value: middleware,
          path: [...path, "middlewares", middlewareIndex],
        });
      });
    });
    const routes = groups.flatMap((group) => emitRoutes(group, reporting, routesBelow(service)));
    if (routes.length > 0) lowered.set(service, routes);
  }
  return { fragment: {}, routes: Object.fromEntries(lowered) };
};

const decodeEndpoint = Schema.decodeUnknownResult(EndpointInput, { onExcessProperty: "error" });

export const servedHttpPorts = (
  service: V4Wire,
  serviceFacts: Lando3TranslatorPorts["serviceFacts"],
): ReadonlySet<number> => {
  const ports = new Set<number>();
  for (const endpoint of Array.isArray(service.endpoints) ? service.endpoints : []) {
    const result = decodeEndpoint(endpoint);
    if (
      Result.isSuccess(result) &&
      (result.success.protocol === "http" || result.success.protocol === "https")
    )
      ports.add(result.success.port);
  }
  // PHP that only runs commands serves nothing by itself.
  if (Array.isArray(service.endpoints) || service.via === "cli" || service.via === "fpm") return ports;
  const resolution =
    typeof service.type === "string" ? resolveCatalogType(service.type, serviceFacts) : undefined;
  if (resolution?._tag === "resolved" && resolution.id !== "compose" && resolution.id !== "lando") {
    // Only an HTTP port counts. A database containerPort is TCP, so a route to it
    // still needs an HTTP endpoint; inventing port 80 would hide that.
    const facts = serviceFacts[resolution.id];
    const httpPort = facts?.httpPort;
    if (httpPort !== undefined)
      ports.add(
        typeof service.port === "number" && facts?.listener?.port === httpPort ? service.port : httpPort,
      );
  }
  return ports;
};

interface ServiceViews {
  readonly authored: ReadonlyMap<string, V4Wire>;
  readonly external: ReadonlyMap<string, V4Wire>;
  readonly serviceFacts: Lando3TranslatorPorts["serviceFacts"];
}

type Views = Omit<ServiceViews, "authored">;

/** Where PHP behind nginx listens, unless it sets a port. */
const FPM_PORT = 9000;

/** The port of a catalog service that Lando 4 declares as TCP, and whether the server answers HTTP there. */
export const tcpListener = (
  name: string,
  { authored, external, serviceFacts }: ServiceViews,
): { readonly port: number; readonly speaksHttp: boolean; readonly service: V4Wire } | undefined => {
  const service = { ...external.get(name), ...authored.get(name) };
  const resolution =
    typeof service.type === "string" ? resolveCatalogType(service.type, serviceFacts) : undefined;
  if (resolution?._tag !== "resolved") return undefined;
  const facts = serviceFacts[resolution.id];
  if (service.via === "fpm" && resolution.id === "php")
    return { port: numericPort(service.port) ?? FPM_PORT, speaksHttp: false, service };
  const port = numericPort(service.port) ?? facts?.listener?.port;
  if (port === undefined || facts?.httpPort === facts?.listener?.port) return undefined;
  if (facts?.httpPort === port || servedHttpPorts(service, serviceFacts).has(port)) return undefined;
  return { port, speaksHttp: CATALOG[resolution.id]?.speaksHttp === true, service };
};

const decodePorts = Schema.decodeUnknownResult(ServiceConfig);

/**
 * Endpoints that declare a port as HTTP and keep every publication, since a list of them replaces what Lando
 * reads from `ports`. `undefined` when Lando 4 does not take the ports as written.
 */
const httpEndpoints = (port: number, ports: unknown): readonly unknown[] | undefined => {
  if (ports === undefined) return [`http:${port}`];
  const published = publishedEndpoints(port, ports);
  return published === undefined || published.some(({ protocol }) => protocol === "http")
    ? published
    : [`http:${port}`, ...published];
};

const publishedEndpoints = (httpPort: number | undefined, ports: unknown) => {
  const decoded = decodePorts({ ports });
  if (Result.isFailure(decoded)) return undefined;
  return (decoded.success.ports ?? []).map(({ target, published: hostPort, hostIp, protocol }) => ({
    kind: "published",
    protocol: target === httpPort && protocol === "tcp" ? "http" : protocol,
    port: target,
    publication: {
      ...(hostIp === undefined ? {} : { bindAddress: hostIp }),
      ...(hostPort === undefined ? {} : { hostPort }),
    },
  }));
};

/** An earlier file's `endpoints` replace any `ports`, so ports a later file publishes join them there. */
const withPortsAsEndpoints = (services: Map<string, V4Wire>, { external, serviceFacts }: Views): void => {
  for (const [name, { ports, ...service }] of services) {
    const held = external.get(name)?.endpoints;
    if (!Array.isArray(ports) || !Array.isArray(held) || service.endpoints !== undefined) continue;
    const http = [...servedHttpPorts({ endpoints: held }, serviceFacts)];
    const added = ports.map((port: unknown) => {
      const [endpoint] = publishedEndpoints(undefined, [port]) ?? [];
      return endpoint !== undefined && endpoint.protocol === "tcp" && http.includes(endpoint.port)
        ? { ...endpoint, protocol: "http" }
        : endpoint;
    });
    if (added.includes(undefined)) continue;
    const isPublished = (endpoint: unknown) =>
      added.some((port) => port !== undefined && endpoint === `${port.protocol}:${port.port}`);
    services.set(name, {
      ...service,
      endpoints: [...held.filter((endpoint) => !isPublished(endpoint)), ...added],
    });
  }
};

export interface UnroutablePort {
  readonly port: number;
  /** Whether the server answers HTTP there, but Lando 4 cannot be told so. */
  readonly speaksHttp: boolean;
}

/** The port on which a service cannot take a route, for `lowerProxy`. */
export const unroutablePort =
  (views: ServiceViews) =>
  (name: string): UnroutablePort | undefined => {
    const listener = tcpListener(name, views);
    return listener === undefined ||
      (listener.speaksHttp && httpEndpoints(listener.port, listener.service.ports) !== undefined)
      ? undefined
      : listener;
  };

/** Declare HTTP where a route reaches a server that speaks it on a port Lando 4 treats as TCP. */
export const declareHttpListeners = (
  routed: V4Wire,
  services: Map<string, V4Wire>,
  report: Report,
  views: Views,
): void => {
  withPortsAsEndpoints(services, views);
  for (const [name, routes] of Object.entries(routed)) {
    const listener = tcpListener(name, { ...views, authored: services });
    if (listener?.speaksHttp !== true || !Array.isArray(routes)) continue;
    if (!routes.some((route: unknown) => mapping(route).endpoint === listener.port)) continue;
    const { ports: _published, ...service } = services.get(name) ?? {};
    services.set(name, { ...service, endpoints: httpEndpoints(listener.port, listener.service.ports) });
    report(
      "generated",
      ["proxy", name],
      `Declared port ${listener.port} of ${name} as HTTP, so its route works. Lando 4 treats it as plain TCP otherwise.`,
      `Keep the port under services.${name}.endpoints while a route uses it.`,
    );
  }
};

/** The port that portless routes must name, because beside a route to another port Lando 4 can't tell. */
export const sharedHttpPort = (
  routes: readonly unknown[],
  facts: Lando3TranslatorPorts["serviceFacts"][string] | undefined,
): number | undefined => {
  const httpPort = facts?.httpPort;
  return httpPort !== facts?.listener?.port &&
    routes.some((entry) => ![undefined, httpPort].includes(numericPort(mapping(entry).endpoint)))
    ? httpPort
    : undefined;
};

/**
 * Lando 3 sent a route to any container port and spoke HTTP to it, defaulting
 * to port 80. Lando 4 binds routes with numeric selectors; when a known service
 * has no served HTTP(S) listener, portless routes get `endpoint: 80`. Authored
 * selectors stay on the route.
 */
export const bindPortlessRouteDefaults = (
  routed: V4Wire,
  services: ReadonlyMap<string, V4Wire>,
  report: Report,
  options: {
    readonly external: ReadonlyMap<string, V4Wire>;
    readonly serviceFacts: Lando3TranslatorPorts["serviceFacts"];
  },
): void => {
  for (const [name, written] of Object.entries(routed)) {
    const routes: unknown = isLandofileOverride(written) ? written.value : written;
    if (!Array.isArray(routes)) continue;
    const authored = services.get(name);
    const recipe = options.external.get(name);
    // Unknown or blocked services keep existing diagnostics; do not guess a port.
    if (authored === undefined && recipe === undefined) continue;
    if (recipe?.type === null || recipe?.port === null) continue;
    const { services: effective } = mergeLandofiles([
      { services: { [name]: recipe ?? {} } },
      { services: { [name]: authored ?? {} } },
    ]);
    const service = hasPlainObjectPrototype(effective) ? effective[name] : undefined;
    if (!hasPlainObjectPrototype(service)) continue;
    if (CATALOG[catalogTypeId(String(service.type).split(":")[0] ?? "")]?.movedFromPort80 === true)
      routes.forEach((entry, index) => {
        if (mapping(entry).endpoint !== LANDO3_DEFAULT_PORT) return;
        const { endpoint: _, ...route } = mapping(entry);
        routes[index] = route;
      });
    const facts = options.serviceFacts[catalogTypeId(String(service.type).split(":")[0] ?? "")];
    const served = servedHttpPorts(service, options.serviceFacts);
    // Known HTTP(S) keeps portless selection on the catalog/authored default.
    if (served.size > 0) {
      const httpPort = sharedHttpPort(routes, facts);
      if (httpPort !== undefined)
        routes.forEach((entry, index) => {
          if (hasPlainObjectPrototype(entry) && entry.endpoint === undefined)
            routes[index] = { ...entry, endpoint: httpPort };
        });
      continue;
    }
    let defaulted = false;
    routes.forEach((entry, index) => {
      if (!hasPlainObjectPrototype(entry) || entry.endpoint !== undefined) return;
      routes[index] = { ...entry, endpoint: LANDO3_DEFAULT_PORT };
      defaulted = true;
    });
    // One diagnostic at the service proxy entry: split scheme halves share that owner,
    // and synthetic indices after a secure-filter split have no authored span.
    if (defaulted)
      report(
        "generated",
        ["proxy", name],
        `Set portless route endpoints to port ${LANDO3_DEFAULT_PORT} on ${name}; Lando 3 defaulted portless routes to container port 80.`,
        `Review services.${name}.routes endpoint values if the service listens on a different port.`,
      );
  }
};
