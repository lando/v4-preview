/**
 * What still refers to a service that one of the app's files changed.
 *
 * Lando 3 built an app from what its files said and nothing more. A Lando 4 recipe also brings tasks,
 * variables, routes, and a web server that expect the services it made, and a file already converted can
 * hold more of them. When a Lando 3 file gives such a service another type, or takes it away, they have to
 * change with it, or Lando 4 refuses the whole app.
 */
import { DATABASE_FAMILY_ENV_KEYS } from "@lando/sdk/database-creds";
import { isLandofileOverride, isMergeDirective, override, reset } from "@lando/sdk/landofile";
import { CATALOG, isServer, typeId } from "./catalog.ts";
import { isAppserverComposerTask } from "./composer-version.ts";
import type { Lando3TranslatorPorts } from "./contract.ts";
import { DEFAULT_HOSTNAME, EXPRESSION, addressesOf, followUrl, sharedAddress } from "./frontend-move.ts";
import { isMysql } from "./lando3-defaults.ts";
import { equal } from "./layer-delta-values.ts";
import { LANDO3_DEFAULT_PORT, keptPort, lando3ReachedPort, numericPort } from "./lower-listen-port.ts";
import { routedPorts, servedHttpPorts, sharedHttpPort, tcpListener } from "./lower-proxy.ts";
import { type V4Wire, asList } from "./lowering-contract.ts";
import { type Report, list } from "./lowering-report.ts";
import { withStartedBackend } from "./recipe-conflicts.ts";
import { mapping } from "./recipe-layer-choices.ts";

type Tasks = Record<string, V4Wire | false>;

export interface ChangedApp {
  /** What this file writes about each service. Changed in place, like `tasks`. */
  readonly services: Map<string, V4Wire>;
  readonly tasks: Tasks;
  /** The routes this file adds, by service. */
  readonly routes: V4Wire;
  /** The steps of each event in this file. Changed in place. */
  readonly events: Record<string, unknown>;
  /** The steps the files already converted hold. */
  readonly eventsBelow: V4Wire;
  /** The services of the recipe and of the files below, by name. */
  readonly names: readonly string[];
  /** A service with this file's settings on top, or `undefined` when the app has none by that name. */
  readonly effective: (name: string) => V4Wire | undefined;
  /** Whether this file takes the service away. */
  readonly isRemoved: (name: string) => boolean;
  /** Whether another service of this file names the service or its URL. */
  readonly isNamedHere: (name: string) => boolean;
  /** Whether a file already converted set the service up. */
  readonly isConverted: (name: string) => boolean;
  /** Whether a file already converted took the service away. */
  readonly isRemovedBelow: (name: string) => boolean;
  readonly tasksBelow: ReadonlyMap<string, V4Wire>;
  /** Whether the files already converted reach the service, so they decided its port. */
  readonly isReachedBelow: (name: string) => boolean;
  /** Routes the files already converted hold. */
  readonly routesBelow: V4Wire;
  readonly slug: string;
  readonly serviceFacts: Lando3TranslatorPorts["serviceFacts"];
  readonly report: Report;
  /** For what a later file can still settle. */
  readonly reportUnsettled: Report;
  /** The setting of a service that the app's author wrote, by its Lando 4 name. */
  readonly settingOf: (name: string, ...keys: readonly string[]) => readonly (string | number)[];
}

/** The type each launcher belongs to. */
const LAUNCHERS: Readonly<Record<string, string>> = {
  ":php-local": "php",
  ":drupal-local": "php",
  ":node-local": "node",
  ":node-install-run": "node",
};

const REFERENCE = /(?<![\w.])(?:services(?:\.([\w-]+)|\["([^"]+)"\])|service)\.(\w+)/gu;

const expressionsIn = (value: unknown): readonly string[] => {
  if (typeof value === "string") return value.match(EXPRESSION) ?? [];
  if (isLandofileOverride(value)) return expressionsIn(value.value);
  return (Array.isArray(value) ? value : Object.values(mapping(value))).flatMap(expressionsIn);
};

const launcherOf = (command: unknown): string | undefined => {
  const [head] = Array.isArray(command) ? command : String(command ?? "").split(/\s/u);
  return typeof head === "string" && Object.hasOwn(LAUNCHERS, head) ? head : undefined;
};

const CONNECTION_URL_TYPES: ReadonlySet<string> = new Set([
  "mariadb",
  "mongodb",
  "mysql",
  "postgres",
  "redis",
  "valkey",
]);

/** Whether a service gives others what `services.<name>.<fact>` reads. */
const offers = (service: V4Wire, fact: string, facts: ChangedApp["serviceFacts"]): boolean => {
  const id = typeId(service.type);
  if (id === "") return true;
  switch (fact) {
    case "creds":
      return Object.hasOwn(DATABASE_FAMILY_ENV_KEYS, id);
    case "port":
      return facts[id]?.listener !== undefined || facts[id]?.httpPort !== undefined;
    case "url":
      return servedHttpPorts(service, facts).size > 0;
    case "connectionUrl":
      return CONNECTION_URL_TYPES.has(id);
    default:
      return true;
  }
};

/** The service an entry of `depends_on` or `hosts` names, in either spelling. */
const serviceOf = (entry: unknown): string =>
  typeof entry === "string" ? entry : String(mapping(entry).service ?? "");

const runsPhp = (service: V4Wire): boolean => typeId(service.type) === "php" && service.via !== "cli";

/** A route to port 80 of a service whose type now answers on another one. */
const withoutPort = (route: unknown, port: number | undefined): V4Wire => {
  const { endpoint: _endpoint, ...rest } = mapping(route);
  return port === undefined ? rest : { ...rest, endpoint: port };
};

/** Follow the services this file changed through everything that names them. */
export const followChangedServices = (
  app: ChangedApp,
): { readonly routes: V4Wire; readonly removed: ReadonlySet<string> } => {
  const { services, tasks, serviceFacts, report, settingOf } = app;
  const removed = new Set(app.names.filter((name) => app.isRemoved(name)));
  /** Web servers that went with the PHP behind them, which a note of their own says. */
  const followed = new Set<string>();
  /** The ones whose addresses went to the service behind them. */
  const moved = new Set<string>();
  const routed: Record<string, unknown> = { ...app.routes };
  const routesBelow: Record<string, unknown> = { ...app.routesBelow };
  const isRemoved = (name: string) => removed.has(name) || app.isRemoved(name);
  const effective = (name: string) => (isRemoved(name) ? undefined : app.effective(name));
  const isMissing = (name: string) => isRemoved(name) || app.isRemovedBelow(name);
  const names = () => [...new Set([...app.names, ...services.keys()])].filter((name) => !removed.has(name));
  const change = (name: string, settings: V4Wire) =>
    services.set(name, { ...services.get(name), ...settings });
  const tasksNow = (): readonly (readonly [string, V4Wire])[] =>
    [...new Set([...app.tasksBelow.keys(), ...Object.keys(tasks)])].flatMap((name) => {
      const own = tasks[name];
      return own === false ? [] : [[name, { ...app.tasksBelow.get(name), ...own }] as const];
    });

  // nginx only passes requests on to PHP.
  for (const name of names()) {
    const { type, backend, routes } = effective(name) ?? {};
    const service = typeof backend === "string" ? effective(backend) : undefined;
    if (typeId(type) !== "nginx" || typeof backend !== "string") continue;
    if (service === undefined && isRemoved(backend)) {
      removed.add(name);
      followed.add(name);
      services.delete(name);
      report(
        "needs-review",
        settingOf(backend),
        `Removed services.${name} too, the nginx in front of ${backend}.`,
        `If something else uses ${name}, give it a backend this app has.`,
      );
      continue;
    }
    if (service === undefined) continue;
    if (service.type === undefined || runsPhp(service)) continue;
    const written = services.has(name) ? settingOf(name) : [];
    removed.add(name);
    followed.add(name);
    services.delete(name);
    const isCli = typeId(service.type) === "php";
    if (!isCli && Array.isArray(routes) && service.routes === undefined) change(backend, { routes });
    for (const held of [routed, routesBelow]) {
      if (isCli || held[name] === undefined) continue;
      routed[backend] = [...asList(routed[backend]), ...asList(held[name])];
      if (held === routed) delete routed[name];
    }
    if (!isCli) moved.add(name);
    if (!isCli)
      for (const [task, settings] of tasksNow()) {
        const reads = followUrl(settings, name, backend);
        if (Object.keys(reads).length > 0) tasks[task] = { ...mapping(tasks[task]), ...reads };
      }
    // The note about the other type of a converted service says it.
    if (!isCli && app.isConverted(name)) continue;
    report(
      "needs-review",
      settingOf(backend, isCli ? "via" : "type"),
      isCli
        ? `Lando 3 ran no web server with via: cli, so services.${name} was removed${written[0] === "services" ? `, with what this app sets in ${written.join(".")}` : ""}.`
        : `${backend} no longer runs PHP, so services.${name}, the nginx in front of it, was removed.`,
      isCli
        ? `If the command in ${backend} serves pages, set services.${backend}.via to apache and services.${backend}.port to its port, and add the address to services.${backend}.routes.`
        : `Set services.${backend}.port if ${backend} doesn't listen on port 80.`,
    );
  }

  /** Every route to a service: what the files below hold, and what this one adds or puts in its place. */
  const routesNow = (name: string): readonly unknown[] => {
    const own = routed[name];
    return isMergeDirective(own)
      ? asList(mapping(own).value)
      : [...asList(routesBelow[name]), ...asList(own)];
  };

  const views = {
    authored: new Map<string, V4Wire>(),
    external: new Map(names().flatMap((name) => [[name, effective(name) ?? {}] as const])),
    serviceFacts,
  };
  const portOf = (route: unknown): number | undefined => numericPort(mapping(route).endpoint);
  /** The routes that can stay, with the port each one reaches. */
  const usable = (name: string, routes: readonly unknown[]): readonly unknown[] => {
    const service = effective(name);
    if (service === undefined) return [];
    const listener = tcpListener(name, views);
    const served = servedHttpPorts(service, serviceFacts);
    const [only] = served;
    const reached = routes
      .filter(
        (route) =>
          listener === undefined ||
          listener.speaksHttp ||
          (portOf(route) ?? LANDO3_DEFAULT_PORT) !== listener.port,
      )
      .map((route) => ({ route, port: portOf(route) ?? only ?? LANDO3_DEFAULT_PORT }));
    // Lando 3 let two routes share an address. In Lando 4 it goes to one place, the one set last.
    return reached.flatMap(({ route, port }, index) => {
      const { hostname, pathPrefix, scheme = "both", endpoint: _endpoint, ...rest } = mapping(route);
      const isReplaced = reached.slice(index + 1).some((later) => {
        const other = mapping(later.route);
        const { scheme: laterScheme = "both", endpoint: _other, ...otherRest } = other;
        const { hostname: _hostname, pathPrefix: _prefix, ...filters } = otherRest;
        return (
          other.hostname === hostname &&
          other.pathPrefix === pathPrefix &&
          (scheme === "both" || laterScheme === "both" || scheme === laterScheme) &&
          (later.port !== port || (scheme === laterScheme && equal(filters, rest)))
        );
      });
      return isReplaced ? [] : [route];
    });
  };
  /** Whether this file gives an address of a web server's own to the PHP service behind it. */
  const isTakenBack = (name: string, route: unknown): boolean => {
    const { backend } = effective(name) ?? {};
    const { hostname, pathPrefix } = mapping(route);
    return (
      typeof backend === "string" &&
      asList(app.routes[backend]).some((other) => {
        const address = mapping(other);
        return address.hostname === hostname && address.pathPrefix === pathPrefix;
      })
    );
  };
  for (const name of new Set([...Object.keys(routesBelow), ...Object.keys(routed)])) {
    if (isMergeDirective(routed[name])) continue;
    const [before, own] = [asList(routesBelow[name]), asList(routed[name])];
    if (effective(name) === undefined && !isRemoved(name) && !app.isRemovedBelow(name)) continue;
    for (const route of own.map(mapping)) {
      for (const earlier of before.map(mapping)) {
        if (
          earlier.hostname !== route.hostname ||
          earlier.pathPrefix !== route.pathPrefix ||
          (earlier.scheme ?? "both") !== (route.scheme ?? "both")
        )
          continue;
        for (const filter of asList(route.filters).map(mapping)) {
          const held = asList(earlier.filters)
            .map(mapping)
            .find(({ name }) => name === filter.name);
          if (held === undefined || (held.kind === filter.kind && held.header === filter.header)) continue;
          report(
            "needs-review",
            ["proxy", name],
            `In services.${name}.routes for ${route.hostname}, this filter replaces the earlier ${held.header} filter with ${filter.header} because both are named ${filter.name}.`,
            "Give the filters different names in the converted files if both headers should stay.",
          );
        }
      }
    }
    const kept = usable(name, [...before.filter((route) => !isTakenBack(name, route)), ...own]);
    const all = [...before, ...own];
    if (kept.length !== all.length) {
      const gone = all
        .filter((route) => !kept.includes(route))
        .map((route) => mapping(route))
        .filter(
          // The same route written twice loses nothing.
          (route) =>
            !kept.some(
              (other) =>
                mapping(other).hostname === route.hostname &&
                mapping(other).pathPrefix === route.pathPrefix &&
                (portOf(other) ?? LANDO3_DEFAULT_PORT) === (portOf(route) ?? LANDO3_DEFAULT_PORT),
            ),
        );
      const isShared = gone.some((route) => kept.some((other) => mapping(other).hostname === route.hostname));
      const setting = Object.hasOwn(app.routes, name) ? ["proxy", name] : settingOf(name, "type");
      if (gone.length === 0 || moved.has(name)) {
        // Nothing is lost.
      } else if (isShared && effective(name) !== undefined) {
        const [message, remediation] = sharedAddress(name, gone);
        const check = isServer(effective(name)?.type)
          ? ` Check that services.${name}.port is the one the app listens on.`
          : "";
        report("needs-review", setting, message, `${remediation}${check}`);
      } else {
        const removedRoutes = `Removed the ${gone.length === 1 ? "route" : "routes"} ${addressesOf(gone)} under services.${name}.routes`;
        report(
          "needs-review",
          setting,
          effective(name) === undefined
            ? `${removedRoutes}, which nothing answers any more.`
            : `${removedRoutes}, because ${name} doesn't speak HTTP there.`,
          effective(name) === undefined
            ? `Add the address to the service that serves the app's pages, if it needs one. If a later file adds services.${name} again, add it there, with services.${name}.port.`
            : "Add the address to the service that serves the app's pages, if it needs one.",
        );
      }
    }
    const isAppended = before.every((route, index) => kept[index] === route);
    const isServed = servedHttpPorts(effective(name) ?? {}, serviceFacts).size > 0;
    const port = isServed
      ? sharedHttpPort(
          // Port 80 there means the port that type has now.
          CATALOG[typeId(effective(name)?.type)]?.movedFromPort80 === true
            ? kept.filter((route) => portOf(route) !== LANDO3_DEFAULT_PORT)
            : kept,
          serviceFacts[typeId(effective(name)?.type)],
        )
      : LANDO3_DEFAULT_PORT;
    const settled = kept.map((route) =>
      CATALOG[typeId(effective(name)?.type)]?.movedFromPort80 === true &&
      portOf(route) === LANDO3_DEFAULT_PORT
        ? withoutPort(route, port)
        : (before.includes(route) || !isAppended) &&
            port !== undefined &&
            portOf(route) === undefined &&
            mapping(route).endpoint === undefined
          ? { ...mapping(route), endpoint: port }
          : route,
    );
    const isKept = before.every((route, index) => settled[index] === route);
    if (isKept && settled.length === before.length) delete routed[name];
    else if (isKept) routed[name] = settled.slice(before.length);
    else routed[name] = settled.length === 0 ? reset() : override(settled);
    if (settled.length === 0 && before.length === 0) delete routed[name];
  }

  for (const name of names()) {
    const service = effective(name);
    if (service === undefined || !Array.isArray(service.routes)) continue;
    const routes: readonly unknown[] = service.routes;
    const behind = typeof service.backend === "string" ? asList(routed[service.backend]) : [];
    const isTaken = [...routesNow(name), ...behind].some((route) => {
      const { hostname, pathPrefix, endpoint, filters } = mapping(route);
      return (
        (hostname === `${app.slug}.lndo.site` || hostname === DEFAULT_HOSTNAME) &&
        pathPrefix === undefined &&
        ((endpoint !== undefined && !routes.some((own) => portOf(own) === numericPort(endpoint))) ||
          filters !== undefined)
      );
    });
    const isTcp = tcpListener(name, views) !== undefined;
    if (isTaken || isTcp) change(name, { routes: reset() });
    else if (servedHttpPorts(service, serviceFacts).size === 0 && service.via !== "cli")
      change(name, {
        routes: override(
          routes.map((route) => ({ ...mapping(route), endpoint: portOf(route) ?? LANDO3_DEFAULT_PORT })),
        ),
      });
  }

  // An app's own server that nothing reached so far has no port, and Lando 3 reached it on port 80.
  for (const name of names()) {
    const service = effective(name);
    if (service === undefined || !isServer(service.type)) continue;
    const added = asList(app.routes[name]).map(portOf);
    const isKept = service.port !== undefined && services.get(name)?.port === undefined;
    if (isKept && service.port === LANDO3_DEFAULT_PORT && app.isConverted(name)) {
      const varnish = [...removed].find((other) => {
        const { type, backend } = app.effective(other) ?? {};
        return typeId(type) === "varnish" && backend === name;
      });
      if (varnish !== undefined)
        report(
          "needs-review",
          settingOf(varnish),
          `Removing ${varnish} leaves services.${name}.port at 80, which the earlier file may have set for that backend.`,
          `Remove services.${name}.port from the earlier file if nothing needs ${name} to listen on port 80.`,
        );
    }
    // Another type didn't read this, and Lando 4 sets it from the port of this one.
    const variable = serviceFacts[typeId(service.type)]?.listener?.variable ?? "";
    const asked = numericPort(mapping(service.environment)[variable]);
    if (asked !== undefined && asked !== numericPort(service.port)) {
      const isFree = service.port === undefined;
      change(name, {
        ...(isFree ? { port: asked } : {}),
        environment: { ...mapping(services.get(name)?.environment), [variable]: reset() },
      });
      report(
        "needs-review",
        settingOf(name, "type"),
        isFree
          ? `Moved ${variable} from an earlier file to services.${name}.port, which sets it in Lando 4.`
          : `Removed ${variable} ${asked} of ${name}, because Lando 4 sets it to services.${name}.port, which is ${service.port}.`,
        `If the app listens on another port, set services.${name}.port to it.`,
      );
      if (isFree) continue;
    }
    if (
      isKept &&
      service.port === LANDO3_DEFAULT_PORT &&
      added.some((port) => ![undefined, 80].includes(port))
    )
      report(
        "needs-review",
        ["proxy", name],
        `An earlier file set services.${name}.port to 80, where Lando 3 sent addresses without a port. Lando 4 also passes it to the app as its port, and the addresses under services.${name}.routes go to another one.`,
        `If ${name} listens only on that one, set services.${name}.port to it.`,
      );
    if (
      isKept &&
      service.port !== LANDO3_DEFAULT_PORT &&
      asList(app.routesBelow[name]).length > 0 &&
      added.includes(undefined)
    )
      report(
        "needs-review",
        ["proxy", name],
        `Lando 3 sent an address without a port to port 80. An earlier file set services.${name}.port to ${service.port}, so services.${name}.routes go there.`,
        `If ${name} listens on port 80 too, add :80 to these addresses.`,
      );
    if (service.port !== undefined || app.isReachedBelow(name)) continue;
    const catalogPort = serviceFacts[typeId(service.type)]?.listener?.port;
    const { port, isUsed } = lando3ReachedPort(
      {},
      {
        routed: routedPorts(undefined, [routesNow(name), service.routes]),
        catalogPort,
        established: service,
      },
    );
    // A server put in front of it here goes to port 80.
    const isBackend = [...services].some(([, { backend }]) => backend === name) || app.isNamedHere(name);
    if (!(isUsed || isBackend) || port === catalogPort) continue;
    change(name, { port });
    const { message, remediation } = keptPort(name, port);
    report("generated", settingOf(name, "type"), message, remediation);
  }

  for (const name of names()) {
    const service = effective(name);
    if (service === undefined) continue;
    const { backend } = service;
    if (typeof backend === "string" && effective(backend) === undefined)
      app.reportUnsettled(
        "unsupported",
        settingOf(name, "backends"),
        `${name} sends every request to ${backend}, and this app has no service by that name.`,
        `Set backends on services.${name} to the service that serves the app.`,
      );
    for (const key of ["depends_on", "hosts"]) {
      const named = typeof service[key] === "string" ? [service[key]] : service[key];
      const others = Array.isArray(named) ? named.map(serviceOf) : Object.keys(mapping(named));
      const gone = others.filter(isMissing);
      if (gone.length === 0) continue;
      const kept = Array.isArray(named)
        ? named.filter((other) => !isMissing(serviceOf(other)))
        : Object.fromEntries(Object.entries(mapping(named)).filter(([other]) => !isMissing(other)));
      const isEmpty = gone.length === others.length;
      const { [key]: own, ...rest } = services.get(name) ?? {};
      // Without a host of its own, phpMyAdmin needs a database of the app.
      if (isEmpty && key === "hosts" && !names().some((other) => isMysql(effective(other) ?? {}))) {
        report(
          "needs-review",
          own === undefined ? settingOf(gone[0] ?? "", "type") : settingOf(name, key),
          `${name} looks for a service called ${list(gone)}, which this app no longer has.`,
          `List the database's host under services.${name}.hosts, or remove ${name}.`,
        );
        continue;
      }
      services.set(name, isEmpty ? rest : { ...rest, [key]: kept });
      // An earlier file can name it too, also with the same list.
      if (!equal(effective(name)?.[key], isEmpty ? undefined : kept))
        change(name, { [key]: isEmpty ? reset() : override(kept) });
      const missing = gone.filter((other) => !followed.has(other));
      if (missing.length > 0)
        report(
          "needs-review",
          own === undefined ? settingOf(missing[0] ?? "", "type") : settingOf(name, "overrides", key),
          `Removed ${list(missing)} from services.${name}.${key}. This app no longer has ${missing.length === 1 ? "that service" : "those services"}.`,
          `If ${name} needs another one, add it there.`,
        );
    }
    const started = withStartedBackend(services.get(name) ?? {}, service, effective);
    if (started !== undefined) services.set(name, started);
  }

  /** A URL needs an address without a wildcard. Whether a service has any at all, its recipe decides. */
  const hasAddress = (name: string, { routes }: V4Wire): boolean => {
    const all = [...asList(routes), ...routesNow(name)];
    return all.length === 0 || all.some((route) => !String(mapping(route).hostname).startsWith("*"));
  };
  /** The services that no longer have what the text reads. `self` is the one `service` means. */
  const lacks = (value: unknown, self = ""): readonly string[] =>
    expressionsIn(value).flatMap((text) =>
      [...text.matchAll(REFERENCE)].flatMap(([, plain, quoted, fact = ""]) => {
        const name = plain ?? quoted ?? self;
        const service = effective(name);
        // A name the app doesn't have now can come with a recipe option.
        const isGone = service === undefined ? isRemoved(name) : !offers(service, fact, serviceFacts);
        const isUnaddressed =
          fact === "url" && service !== undefined && !isGone && !hasAddress(name, service);
        return isGone || isUnaddressed ? [name] : [];
      }),
    );
  for (const name of names()) {
    const service = effective(name);
    if (service === undefined) continue;
    const launcher = launcherOf(service.command);
    const isOwn = service.image !== undefined || mapping(service.build).context !== undefined;
    if (launcher === ":node-install-run" && typeId(service.type) === "node" && isOwn) {
      // Lando 4 only installs packages itself in its own images.
      const [, ...script] = asList(service.command).map(String);
      change(name, { command: ["sh", "-c", `npm install && npm run ${script.join(" ")}`] });
    } else if (launcher !== undefined && LAUNCHERS[launcher] !== typeId(service.type)) {
      change(name, { command: reset() });
      report(
        "needs-review",
        settingOf(name, "type"),
        `Removed the recipe's command for ${name}, which only ${LAUNCHERS[launcher]} has.`,
        `If ${name} needs a command, set services.${name}.command.`,
      );
    }
    for (const path of [["environment"], ["dotenv", "values"]] as const) {
      const [section, ...rest] = path;
      const held = rest.reduce<unknown>((value, key) => mapping(value)[key], service[section]);
      const gone = Object.entries(mapping(held)).flatMap(([variable, value]) => {
        const [other] = lacks(value, name);
        return other === undefined ? [] : [{ variable, other }];
      });
      const [first] = gone;
      if (first === undefined) continue;
      const cleared = Object.fromEntries(gone.map(({ variable }) => [variable, reset()]));
      const own = mapping(services.get(name)?.[section]);
      change(name, {
        [section]:
          rest.length === 0
            ? { ...own, ...cleared }
            : { ...own, values: { ...mapping(own.values), ...cleared } },
      });
      report(
        "needs-review",
        settingOf(first.other, "type"),
        `Removed ${list(gone.map(({ variable }) => variable))} from services.${name}.${path.join(".")}. The recipe takes them from ${first.other}, which doesn't have them any more.`,
        `Set them under services.${name}.environment if the app reads them.`,
      );
    }
  }

  const refused = new Map<string, string[]>();
  const homeless = new Map<string, string[]>();
  for (const [task, settings] of tasksNow()) {
    const steps = [settings, ...asList(settings.cmds).map((step) => mapping(step))];
    const gone = steps.map(({ service }) => String(service)).find(isMissing);
    if (gone !== undefined) {
      if (app.tasksBelow.has(task)) tasks[task] = false;
      else delete tasks[task];
      homeless.set(gone, [...(homeless.get(gone) ?? []), task]);
      continue;
    }
    const flags = Object.entries(mapping(settings.flags)).flatMap(([flag, value]) => {
      const { default: chosen, choices, ...rest } = mapping(value);
      const isChoice = steps.some(({ service }) => service === `:${flag}`);
      const named = [chosen, ...asList(choices)].map(String).filter(isMissing);
      if (!isChoice || named.length === 0) return [];
      const left = asList(choices).filter((choice) => !isMissing(String(choice)));
      report(
        "needs-review",
        settingOf(named[0] ?? "", "type"),
        `Removed ${list([...new Set(named)])} from tooling.${task}.flags.${flag}, which chooses the service the task runs in. This app no longer has ${new Set(named).size === 1 ? "that service" : "those services"}.`,
        `Set another default there, or name one with --${flag} each time.`,
      );
      return [
        [
          flag,
          {
            ...rest,
            ...(chosen === undefined || isMissing(String(chosen)) ? {} : { default: chosen }),
            ...(left.length === 0 ? {} : { choices: left }),
          },
        ] as const,
      ];
    });
    if (flags.length > 0)
      tasks[task] = {
        ...mapping(tasks[task]),
        flags: Object.fromEntries(
          Object.entries({ ...mapping(settings.flags), ...Object.fromEntries(flags) }).map(
            ([flag, value]) => [flag, app.tasksBelow.has(task) ? override(value) : value],
          ),
        ),
      };
    const blamed = steps.flatMap((step) => {
      const target = String(step.service ?? settings.service);
      const service = effective(target);
      const launcher = launcherOf(step.cmd);
      return launcher !== undefined &&
        service?.type !== undefined &&
        LAUNCHERS[launcher] !== typeId(service.type)
        ? [target]
        : [];
    })[0];
    const isPhp = (name: string) => [undefined, "php"].includes(typeId(effective(name)?.type) || undefined);
    const withoutComposer =
      isAppserverComposerTask(settings) && !isPhp("appserver") ? "appserver" : undefined;
    const service = blamed ?? withoutComposer ?? lacks(settings)[0];
    if (service === undefined) continue;
    tasks[task] = false;
    refused.set(service, [...(refused.get(service) ?? []), task]);
  }
  for (const [name, gone] of homeless)
    report(
      "needs-review",
      settingOf(name, "type"),
      `Turned off ${list(gone.map((task) => `tooling.${task}`))}, which ran in ${name}. This app no longer has that service.`,
      "Set service to another one, and turn the task on again under tooling.",
    );
  for (const [event, steps] of Object.entries({ ...app.eventsBelow, ...app.events })) {
    const targets = asList(steps).map((step) => String(mapping(step).service));
    const kept = asList(steps).filter((_, index) => !isMissing(targets[index] ?? ""));
    if (kept.length === targets.length) continue;
    if (kept.length > 0) app.events[event] = kept;
    else if (app.eventsBelow[event] !== undefined) app.events[event] = reset();
    else delete app.events[event];
    const gone = [...new Set(targets.filter(isMissing))];
    report(
      "needs-review",
      settingOf(gone[0] ?? "", "type"),
      `Removed the steps of events.${event} that ran in ${list(gone)}. This app no longer has that service.`,
      `If the app still needs them, add them under events.${event} with another service.`,
    );
  }
  for (const [name, gone] of refused)
    report(
      "needs-review",
      settingOf(name, "type"),
      `Turned off ${list(gone.map((task) => `tooling.${task}`))}, which cannot use ${name} as configured here.`,
      "Check the task's service, command, and any service values it reads before turning it on again.",
    );
  return { routes: routed, removed };
};
