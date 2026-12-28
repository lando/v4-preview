/**
 * Lando 3's `<service>_nginx` companion under its Lando 4 name.
 *
 * Lando 3 added `<service>_nginx` beside every PHP service that ran `via: nginx` and let the app
 * customize it, route to it, and run commands in it by that name. Lando 4 splits the pair into two
 * ordinary services, so every converted use of the legacy name has to follow the service that now
 * fronts that PHP service. Claims, lookups, and diagnostics keep the legacy name the author wrote.
 */
import { typeId } from "./catalog.ts";
import type { Lando3Path } from "./contract.ts";
import { type V4Wire, asList, hasPlainObjectPrototype } from "./lowering-contract.ts";
import type { Report } from "./lowering-report.ts";
import { mapping } from "./recipe-layer-choices.ts";
import { legacyConfigKey } from "./recipe-options.ts";
import type { RecipePrefixFacts } from "./recipe-prefix-facts.ts";

/** Legacy companion name to the Lando 4 nginx service that replaces it. */
export type NginxCompanions = ReadonlyMap<string, string>;

export interface CompanionDecisions {
  readonly companions: NginxCompanions;
  /** Companions with no nginx service in this file's app: reported, or converted by another file. */
  readonly missing: ReadonlySet<string>;
}

const COMPANION = /^(.+)_nginx$/u;
const MAIL_SENDERS = ["hogfrom", "mailFrom", "sendFrom"];

interface ServiceUse {
  readonly name: string;
  readonly path: Lando3Path;
}

/** Every place a Lando 3 file names a service. */
const serviceUses = (doc: V4Wire): readonly ServiceUse[] => {
  const uses: ServiceUse[] = [];
  const at = (path: Lando3Path, name: unknown) => {
    if (typeof name === "string") uses.push({ name, path });
  };
  const list = (value: unknown, path: Lando3Path) => {
    if (Array.isArray(value)) for (const [index, name] of value.entries()) at([...path, index], name);
    else if (hasPlainObjectPrototype(value)) for (const name of Object.keys(value)) at([...path, name], name);
    else at(path, value);
  };
  /** The one service a `{service: command}` step names, since Lando 3 ran only the first. */
  const step = (value: unknown, path: Lando3Path) => {
    const [name] = Object.keys(mapping(value));
    if (name !== undefined) at([...path, name], name);
    return name;
  };
  for (const [name, value] of Object.entries(mapping(doc.services))) {
    const service = mapping(value);
    const path = ["services", name];
    at(path, name);
    list(service.depends_on, [...path, "depends_on"]);
    for (const nested of ["overrides", "services"])
      list(mapping(service[nested]).depends_on, [...path, nested, "depends_on"]);
    for (const key of ["backend", "backends", ...MAIL_SENDERS]) list(service[key], [...path, key]);
  }
  for (const name of Object.keys(mapping(doc.proxy))) at(["proxy", name], name);
  for (const [name, value] of Object.entries(mapping(doc.tooling))) {
    const task = mapping(value);
    const path = ["tooling", name];
    at([...path, "service"], task.service);
    const targets = [
      task.service,
      ...(Array.isArray(task.cmd)
        ? task.cmd.map((entry: unknown, index) => step(entry, [...path, "cmd", index]))
        : [step(task.cmd, [...path, "cmd"])]),
    ];
    // `service: :site` runs the task in the service its own `site` option names.
    for (const [option, settings] of Object.entries(mapping(task.options)))
      if (targets.includes(`:${option}`))
        for (const key of ["default", "choices"])
          list(mapping(settings)[key], [...path, "options", option, key]);
  }
  for (const [event, steps] of Object.entries(mapping(doc.events)))
    if (Array.isArray(steps))
      for (const [index, entry] of steps.entries()) step(entry, ["events", event, index]);
  return uses;
};

const isNginxVia = (via: unknown): via is string => typeof via === "string" && /^nginx(?::|$)/u.test(via);

const definesItself = (service: V4Wire): boolean => service.type !== undefined || service.api === 4;
const hasOwnImage = (service: V4Wire): boolean =>
  mapping(service.overrides).image !== undefined || mapping(service.overrides).build !== undefined;

/**
 * Lando 3 recipes named the app's service `appserver`. When the Lando 4 recipe has none, its primary
 * service took that place.
 */
export const renamedAppserver = (
  doc: V4Wire,
  facts: RecipePrefixFacts | undefined,
  report: Report,
): ReadonlyMap<string, string> => {
  const services = mapping(doc.services);
  const primary = facts?.primary;
  // Lando 3's recipe always had an appserver, so a file that gives it another type changes the recipe's.
  const renames = facts?.hasRecipe === true && primary !== undefined && !facts.services.has("appserver");
  if (renames && services.appserver !== undefined && services[primary] !== undefined)
    report(
      "unsupported",
      ["services", primary],
      `The recipe's appserver is named ${primary} in Lando 4, so this ${primary} service would replace it.`,
      "Rename this service and update references to it. If you meant the app itself, move these settings to services.appserver.",
    );
  return new Map(renames ? [["appserver", primary]] : []);
};

/**
 * Decide each companion once for a file prefix, from the PHP service's own `via` or its known frontends.
 * Another file can turn nginx on or off, so `elsewhere` holds what the other prefixes decided.
 */
export const nginxCompanions = (
  doc: V4Wire,
  facts: RecipePrefixFacts | undefined,
  report: Report,
  elsewhere: NginxCompanions = new Map(),
  /** Whether the last of the files wrote what is at a path. */
  isOwn: (path: Lando3Path) => boolean = () => false,
): CompanionDecisions => {
  const services = mapping(doc.services);
  const missing = new Set<string>();
  const companions = new Map<string, string>();
  const decided = new Set<string>();
  const uses = serviceUses(doc);
  for (const { name: legacy, path } of uses) {
    if (decided.has(legacy)) continue;
    decided.add(legacy);
    const base = COMPANION.exec(legacy)?.[1];
    if (base === undefined) continue;
    const own = mapping(services[legacy]);
    if (definesItself(own) || definesItself(mapping(facts?.services.get(legacy)))) continue;
    const { via, type } = mapping(services[base]);
    // `via` changes nothing on a service that already has a frontend.
    const inherits =
      via === undefined ||
      type === undefined ||
      facts?.establishedServices.has(base) === true ||
      (typeId(type) === "php" && facts?.recipeServices.has(base) === true);
    const [frontend, ...others] = inherits ? (facts?.nginxFrontends.get(base) ?? []) : [];
    // Lando 3 added nginx only for PHP, whatever via said.
    if (frontend === undefined && isNginxVia(via) && (typeId(type) || "php") === "php") {
      companions.set(legacy, `${base}-nginx`);
      continue;
    }
    if (frontend === undefined) {
      const known = hasPlainObjectPrototype(services[base]) || facts?.services.has(base) === true;
      if (!known || facts?.services.has(legacy) === true || hasOwnImage(own)) continue;
      const optional = via === undefined ? facts?.frontendOptions.get(base) : undefined;
      const placed = elsewhere.get(legacy);
      if (placed !== undefined) {
        // The recipe can hold its settings under the option; otherwise they go where nginx is added.
        if (optional?.service === placed) companions.set(legacy, placed);
        else {
          missing.add(legacy);
          for (const use of uses)
            if (use.name === legacy && use.path[0] !== "services" && isOwn(use.path))
              report(
                "dropped",
                use.path,
                `${legacy} is only there while ${base} has via: nginx, which another file changes, so this was left out.`,
                `Use ${base} instead of ${legacy}, or set via: nginx on ${base} in this file.`,
              );
        }
        continue;
      }
      // An app runs without a sender that isn't there, and lowering says which one that was.
      if (uses.every((use) => use.name !== legacy || MAIL_SENDERS.includes(String(use.path[2])))) continue;
      const instead = `use ${base} instead of ${legacy}, or define a service named ${legacy} with its own type, then convert again.`;
      report(
        "unsupported",
        path,
        `No nginx service fronts ${base} in the converted app, so ${legacy} does not exist.`,
        optional === undefined
          ? `${instead.charAt(0).toUpperCase()}${instead.slice(1)}`
          : `The ${optional.recipeId} recipe adds one when its ${optional.option} option is ${optional.value}: set ${legacyConfigKey(optional.recipeId, optional.option)}: ${optional.value} under config here. Otherwise ${instead}`,
      );
      missing.add(legacy);
      continue;
    }
    if (others.length > 0) {
      report(
        "unsupported",
        path,
        `${legacy} could be any of ${[frontend, ...others].join(", ")}, which all serve ${base}.`,
        `Use the Lando 4 service name you mean instead of ${legacy}, then convert again.`,
      );
      continue;
    }
    if (definesItself(mapping(services[frontend]))) {
      report(
        "unsupported",
        ["services", frontend],
        `${legacy} is now ${frontend}, but this file already defines another service named ${frontend}.`,
        `Rename the authored ${frontend} service and update references to it before converting.`,
      );
      continue;
    }
    companions.set(legacy, frontend);
  }
  return { companions, missing };
};

/**
 * The service without a `via` that its existing nginx frontend already decides. Lando 3 swapped the web
 * server in place; here nginx is a service of its own, which a setting on the PHP service cannot remove.
 */
export const withoutFrontendVia = (
  path: Lando3Path,
  service: unknown,
  frontends: readonly string[],
  report: Report,
): unknown => {
  if (!hasPlainObjectPrototype(service) || typeof service.via !== "string") return service;
  const { via, ...rest } = service;
  const names = frontends.join(", ");
  if (isNginxVia(via)) {
    if (via !== "nginx")
      report(
        "needs-review",
        [...path, "via"],
        `${names} already serves this app with nginx, and the version after nginx: was not kept.`,
        `Set type: nginx:<version> on services.${names} if the app needs a specific nginx version.`,
      );
    return rest;
  }
  if (!/^apache(?::|$)/u.test(String(via))) return service;
  report(
    "dropped",
    [...path, "via"],
    `The converted app still serves PHP with nginx, through ${names}, not with Apache, so services.${path.at(-1)} and services.${names} stay as they are, and addresses are under services.${names}.routes, not services.${path.at(-1)}.routes. nginx ignores .htaccess files.`,
    "Move the rewrite and access rules in .htaccess to an nginx config file, or start from a recipe that uses Apache, such as lamp.",
  );
  return rest;
};

/** Lando 3 read only `overrides` and `app_mount` from a companion's own entry. */
export const companionOverrides = (
  legacy: string,
  service: V4Wire,
  target: string,
  report: Report,
): Record<string, unknown> => {
  for (const key of Object.keys(service))
    if (key !== "overrides" && key !== "app_mount")
      report(
        "dropped",
        ["services", legacy, key],
        `Lando 3 read only overrides and app_mount here, so ${key} never applied to ${legacy}.`,
        `Set it on services.${target} if you want it to apply in Lando 4.`,
      );
  return Object.fromEntries(
    ["overrides", "app_mount"].filter((key) => service[key] !== undefined).map((key) => [key, service[key]]),
  );
};

const renamedKeys = (value: unknown, rename: (name: string) => string): unknown => {
  if (Array.isArray(value))
    return value.map((entry: unknown) => (typeof entry === "string" ? rename(entry) : entry));
  if (!hasPlainObjectPrototype(value)) return typeof value === "string" ? rename(value) : value;
  return Object.fromEntries(Object.entries(value).map(([name, entry]) => [rename(name), entry]));
};

const renamedStep = (step: unknown, rename: (name: string) => string): unknown =>
  hasPlainObjectPrototype(step) && typeof step.service === "string"
    ? { ...step, service: rename(step.service) }
    : step;

const SERVICE_REFERENCES = ["depends_on", "backend"] as const;

/** Point one converted service's references at the companions' Lando 4 names. */
export const renameServiceReferences = (service: V4Wire, companions: NginxCompanions): V4Wire => {
  const rename = (name: string) => companions.get(name) ?? name;
  return {
    ...service,
    ...Object.fromEntries(
      SERVICE_REFERENCES.flatMap((key) =>
        service[key] === undefined ? [] : [[key, renamedKeys(service[key], rename)]],
      ),
    ),
  };
};

/** Point converted tasks at the companions, including an option that chooses the task's service. */
export const renameTasks = (
  tasks: Readonly<Record<string, V4Wire | false>>,
  companions: NginxCompanions,
  /** Services the app doesn't have, which no option can choose. */
  missing: ReadonlySet<string> = new Set(),
): Readonly<Record<string, V4Wire | false>> => {
  const rename = (name: string) => companions.get(name) ?? name;
  const known = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.filter((name) => !missing.has(String(name)))
      : missing.has(String(value))
        ? undefined
        : value;
  return Object.fromEntries(
    Object.entries(tasks).map(([name, task]) => {
      if (task === false) return [name, task];
      const steps = Array.isArray(task.cmds) ? task.cmds : [];
      const selectors = new Set(
        [task, ...steps].flatMap((entry: unknown) => {
          const { service } = mapping(entry);
          return typeof service === "string" && service.startsWith(":") ? [service.slice(1)] : [];
        }),
      );
      const flags = mapping(task.flags);
      return [
        name,
        {
          ...task,
          ...(typeof task.service === "string" ? { service: rename(task.service) } : {}),
          ...(steps.length === 0 ? {} : { cmds: steps.map((step: unknown) => renamedStep(step, rename)) }),
          ...(task.flags === undefined
            ? {}
            : {
                flags: Object.fromEntries(
                  Object.entries(flags).map(([flag, value]) => {
                    if (!selectors.has(flag) || !hasPlainObjectPrototype(value)) return [flag, value];
                    const { default: chosen, choices, ...rest } = value;
                    const [first, all] = [known(chosen), known(choices)];
                    return [
                      flag,
                      {
                        ...rest,
                        ...(first === undefined ? {} : { default: renamedKeys(first, rename) }),
                        ...(all === undefined ? {} : { choices: renamedKeys(all, rename) }),
                      },
                    ];
                  }),
                ),
              }),
        },
      ];
    }),
  );
};

export const renameEvents = (events: V4Wire, companions: NginxCompanions): V4Wire => {
  const rename = (name: string) => companions.get(name) ?? name;
  return Object.fromEntries(
    Object.entries(events).map(([event, steps]) => [
      event,
      Array.isArray(steps) ? steps.map((step: unknown) => renamedStep(step, rename)) : steps,
    ]),
  );
};

/** Routes for a companion join the routes written for its Lando 4 name. */
export const renameRoutes = (routed: V4Wire, companions: NginxCompanions): V4Wire => {
  const renamed: Record<string, unknown> = {};
  for (const [service, routes] of Object.entries(routed)) {
    const target = companions.get(service) ?? service;
    renamed[target] = [...asList(renamed[target]), ...asList(routes)];
  }
  return renamed;
};

/** Report every converted use of a legacy companion name once, at the place the author wrote it. */
export const reportCompanions = (
  doc: V4Wire,
  events: V4Wire,
  companions: NginxCompanions,
  report: Report,
): void => {
  for (const { name, path } of serviceUses(doc)) {
    const target = companions.get(name);
    if (target === undefined || (path[0] === "events" && !Object.hasOwn(events, String(path[1])))) continue;
    report(
      "rewritten",
      path,
      `Lando 3's ${name} is the ${target} service in Lando 4.`,
      `Use ${target} instead of ${name} from now on.`,
    );
  }
};
