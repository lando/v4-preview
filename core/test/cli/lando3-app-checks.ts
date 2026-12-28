/**
 * What has to hold for every Lando 3 app that converts, whichever settings and files it has. Each app converts
 * the way `lando app:config:translate --write` does it, all files at once and one file after the other.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { configTranslators } from "@lando/lando4";
import { loadLandofileLayers } from "@lando/landofile/service";
import { isPlainRecord } from "@lando/sdk/landofile";
import type { ConfigTranslateDiagnostic, ConfigTranslateOutput } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { appConfigTranslate } from "../../src/cli/commands/app-config-translate.ts";
import type { Files } from "./lando3-app-generator.ts";
import { convertedFileName, loadCorpusTranslator, makeLinter } from "./lando3-corpus-fixture.ts";

type Path = readonly (string | number)[];
const mapping = (value: unknown): Readonly<Record<string, unknown>> => (isPlainRecord(value) ? value : {});

const lando3 = await loadCorpusTranslator();
const lando4 = await configTranslators.get("lando4")?.();
if (lando4 === undefined) throw new Error("Missing production lando4 translator");

const linter = makeLinter();
export const disposeChecks = linter.dispose;

interface Conversion {
  readonly outputs: readonly ConfigTranslateOutput[];
  readonly diagnostics: readonly ConfigTranslateDiagnostic[];
  readonly deleted: readonly string[];
  /** The converted files' text. */
  readonly texts: Files;
  /** What lint found wrong while files both versions can read were still as written. */
  readonly leftAlone?: readonly string[];
}
/** Files an app's settings name, which lint looks for. */
const PROJECT_FILES = ["php.ini", "other.ini", "my.cnf", "site.conf", "server.conf", "docker/Dockerfile"];

/** Run `lando app:config:translate --from lando3 --write` in an app folder. A string says why it refused. */
const runIn = async (app: string, files: readonly string[]): Promise<Conversion | string> => {
  let outputs: readonly ConfigTranslateOutput[] = [];
  const recording = {
    ...lando3,
    translate: (input: Parameters<typeof lando3.translate>[0]) =>
      lando3.translate(input).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            outputs = result.outputs;
          }),
        ),
      ),
  };
  const result = await linter.run(
    appConfigTranslate({ cwd: app, from: "lando3", files, translators: [recording, lando4] }).pipe(
      Effect.result,
    ),
  );
  if (Result.isFailure(result)) return result.failure.message.replaceAll(app, "<app>");
  if (result.success.mode !== "preview") throw new Error("Expected a preview.");
  const { diagnostics, targets, deletions } = result.success;
  if (diagnostics.some(({ kind }) => kind === "unsupported"))
    return { outputs: [], deleted: [], diagnostics, texts: {} };
  await Promise.all(targets.map(({ path, content }) => Bun.write(path, content)));
  await Promise.all(deletions.map(({ sourceId }) => rm(join(app, sourceId), { force: true })));
  return {
    outputs,
    deleted: deletions.map(({ sourceId }) => sourceId),
    diagnostics,
    texts: Object.fromEntries(targets.map(({ path, content }) => [path.slice(app.length + 1), content])),
  };
};

/** Convert an app the way its notes say: a file both versions can read has to be named. */
const convertIn = async (app: string): Promise<Conversion | string> => {
  const first = await runIn(app, []);
  if (typeof first === "string") return first;
  const alone = first.diagnostics.filter(({ message }) => message.includes("was left alone"));
  let all: Conversion = {
    ...first,
    diagnostics: first.diagnostics.filter((diagnostic) => !alone.includes(diagnostic)),
  };
  // It stays only where the app works with it as it is, or where converting it doesn't help.
  const leftAlone = alone.length === 0 ? [] : (await evaluate(app)).errors;
  for (const { sourceId, message } of alone) {
    if (!message.includes("--file")) continue;
    const next = await runIn(app, [sourceId]);
    if (typeof next === "string") return next;
    all = {
      deleted: [...all.deleted, ...next.deleted],
      outputs: [...all.outputs, ...next.outputs],
      diagnostics: [...all.diagnostics, ...next.diagnostics],
      texts: { ...all.texts, ...next.texts },
    };
  }
  const isFixed = leftAlone.length > 0 && (await evaluate(app)).errors.length === 0;
  return isFixed ? { ...all, leftAlone } : all;
};

/** A route as the pair it stands for, with port 80 left out where that is the port the service serves. */
const routesOf = (value: unknown, routes: unknown): unknown => {
  if (!Array.isArray(routes)) return routes;
  const service = mapping(value);
  const { type, port = 80 } = service;
  const isWeb = /^(?:php|apache|nginx|phpmyadmin)(?::|$)/u.test(String(type));
  return routes
    .flatMap((route) => {
      const { scheme = "both", endpoint, ...rest } = mapping(route);
      const reached = (isWeb || service.port !== undefined) && endpoint === port ? {} : { endpoint };
      return (scheme === "both" ? ["http", "https"] : [scheme]).map((one) =>
        JSON.stringify({ ...rest, ...reached, scheme: one }),
      );
    })
    .sort();
};

/** How the recipes and conversion write the app's default address. */
const DEFAULT_HOSTNAME = "{{ app.name }}.{{ router.defaultDomain }}";
const isDefaultRoute = (route: unknown): boolean => mapping(route).hostname === DEFAULT_HOSTNAME;

/** A list, also one that replaces the lists below it. */
const listOf = (value: unknown): readonly unknown[] => {
  const { _tag, value: overriding } = mapping(value);
  const items = _tag === "LandofileOverride" ? overriding : value;
  return Array.isArray(items) ? items : [];
};

/** The routes each service has beside the default address, which are the ones an app's `proxy` lists. */
const proxyOf = (services: unknown): Readonly<Record<string, readonly unknown[]>> =>
  Object.fromEntries(
    Object.entries(mapping(services)).flatMap(([name, service]) => {
      const routes = listOf(mapping(service).routes).filter((route) => !isDefaultRoute(route));
      return routes.length === 0 ? [] : [[name, routes]];
    }),
  );

/** Whether a route gives a service the app's default address, which the recipes spell another way. */
const hasDefaultAddress = (routes: unknown): boolean =>
  Array.isArray(routes) &&
  routes.some((route) => {
    const { hostname, endpoint, pathPrefix } = mapping(route);
    return hostname === "app.lndo.site" && endpoint === undefined && pathPrefix === undefined;
  });

/** A task with its one command as `cmd`, and without flags that nothing reads. */
const plainTask = (task: unknown): unknown => {
  const { cmds, flags, ...rest } = mapping(task);
  const [only, ...others] = Array.isArray(cmds) ? cmds : [];
  const isOne = typeof only === "string" && others.length === 0;
  const text = JSON.stringify([rest, cmds]);
  return {
    ...rest,
    // Arguments go to the last command of several, and to the only one with wrapper, which a task with flags
    // of its own does without.
    ...(isOne
      ? { cmd: only, ...(flags === undefined ? { wrapper: true } : {}) }
      : cmds === undefined
        ? {}
        : { cmds }),
    ...(flags === undefined || !/":\w+"|args\.|flags\./u.test(text) ? {} : { flags }),
  };
};

/** Whether no mount covers another one, so their order means nothing. */
const hasOwnTargets = (mounts: unknown): boolean => {
  const targets = Array.isArray(mounts) ? mounts.map((mount) => mapping(mount).target) : [];
  return targets.every((target) => typeof target === "string") && new Set(targets).size === targets.length;
};

const phpServices = (services: unknown): readonly string[] =>
  Object.entries(mapping(services)).flatMap(([name, service]) =>
    /^php\b/u.test(String(mapping(service).type)) ? [name] : [],
  );

/** The order of these lists means nothing, nor does the version of a type beside an image of the app's own. */
const alike = (services: Readonly<Record<string, unknown>>, proxy: Readonly<Record<string, unknown>>) => {
  const php = phpServices(services);
  const tellsAll = (mailFrom: unknown) =>
    Array.isArray(mailFrom) ? php.every((name) => mailFrom.includes(name)) : php.length === 0;
  return Object.fromEntries(
    Object.entries(services).map(([name, value]) => {
      const service = mapping(value);
      const isOwn = service.image !== undefined || mapping(service.build).context !== undefined;
      return [
        name,
        {
          ...service,
          ...(isOwn ? { type: String(service.type).split(":")[0] } : {}),
          ...Object.fromEntries(
            [
              "ports",
              "mailFrom",
              "volumes",
              "depends_on",
              ...(hasOwnTargets(service.mounts) ? ["mounts"] : []),
            ].flatMap((key) => {
              const entries = service[key];
              return Array.isArray(entries)
                ? [[key, [...new Set(entries.map((entry) => JSON.stringify(entry)))].sort()]]
                : [];
            }),
          ),
          ...(Array.isArray(service.command) && service.command[0] === "sh"
            ? { command: `sh -c '${service.command.at(-1)}'` }
            : {}),
          // nginx serves the app's folder by itself.
          ...(service.type === "nginx" && ["/app", "."].includes(String(service.webroot))
            ? { webroot: undefined }
            : {}),
          // All of them is what a mail server tells by itself.
          ...(service.mailFrom !== undefined && tellsAll(service.mailFrom) ? { mailFrom: undefined } : {}),
          // Nothing listens there.
          ...(service.via === "cli" || service.via === "fpm" ? { port: undefined } : {}),
          // `comparable` has the other ones.
          routes:
            hasDefaultAddress(proxy[name]) || !listOf(service.routes).some(isDefaultRoute)
              ? undefined
              : routesOf(service, listOf(service.routes).filter(isDefaultRoute)),
        },
      ];
    }),
  );
};

/** Every setting two versions of a service disagree on, as `creds.user`. */
const differences = (left: unknown, right: unknown, path = ""): readonly (readonly string[])[] =>
  (isPlainRecord(left) || isPlainRecord(right)) &&
  (path === "" || !path.includes(".") || (isPlainRecord(left) && isPlainRecord(right))) &&
  [left, right].every((value) => value === undefined || isPlainRecord(value))
    ? [...new Set([...Object.keys(mapping(left)), ...Object.keys(mapping(right))])].flatMap((key) =>
        differences(mapping(left)[key], mapping(right)[key], path === "" ? key : `${path}.${key}`),
      )
    : Bun.deepEquals(left, right)
      ? []
      : [[path, `${JSON.stringify(left)} instead of ${JSON.stringify(right)}`]];

/** The file in block style with `# at <path>` above every key and item, which it names so a test can find it. */
const annotated = (file: unknown): string => {
  const block = (value: unknown, path: Path, indent: string): string => {
    const entries: readonly (readonly [string | number, unknown])[] = Array.isArray(value)
      ? [...value.entries()]
      : Object.entries(mapping(value));
    if (entries.length === 0) return ` ${JSON.stringify(value)}\n`;
    return `\n${entries
      .map(([key, child]) => {
        const at = [...path, key];
        const mark = typeof key === "number" ? "-" : `${JSON.stringify(key)}:`;
        const nested = typeof child === "object" && child !== null;
        return `${indent}# at ${JSON.stringify(at)}\n${indent}${mark}${
          nested ? block(child, at, `${indent}  `) : ` ${JSON.stringify(child)}\n`
        }`;
      })
      .join("")}`;
  };
  return block(file, [], "").trimStart();
};

/** What each Lando 3 setting can be called after conversion, where that is not its own name. */
const NEW_NAMES: Readonly<Record<string, readonly string[]>> = {
  healthcheck: ["readiness"],
  hogfrom: ["mailFrom"],
  app_mount: ["appMount"],
  config: ["configFiles", "mounts"],
  composer_version: ["composer"],
  core: ["cores"],
  environment: ["port"],
  portforward: ["ports"],
  ssl: ["tls"],
  backends: ["backend"],
  build_as_root: ["build"],
  run: ["build"],
  "config.build": ["build"],
  "config.build_root": ["build"],
  "config.composer_version": ["composer"],
  "config.config": ["configFiles", "mounts"],
  "config.via": ["webserver", "via"],
  "config.database": ["database", "type"],
  "config.drush_uri": ["DRUSH_OPTIONS_URI", "environment"],
};
const NEW_SERVICES: Readonly<Record<string, readonly string[]>> = {
  appserver: ["api"],
  appserver_nginx: ["appserver-nginx", "edge", "web"],
};

/** Whether a comment of the setting at `from` may be at `place`: on that setting, or on something that holds it. */
const belongs = (from: Path, place: Path, fragment: unknown): boolean => {
  const at = place[0] === "variants" ? place.slice(3) : place;
  // Lando 4 has the routes of an app's `proxy` on each service.
  if (from[0] === "proxy")
    return at.length === 0 || (at[0] === "services" && (at.length < 3 || at[2] === "routes"));
  if (at.length < 2) return at.length === 0 || at[0] === from[0] || from[0] === "config";
  const [section, name, ...rest] = from;
  if (section === "config") {
    const key = [name, ...rest].filter((part) => typeof part === "string");
    if (key.length === 0) return at[0] === "recipe" || at.length === 1;
    const names = [...key, ...(NEW_NAMES[`config.${name}`] ?? [])].map(String);
    return (
      (at[0] === "recipe" && at.length <= 2) ||
      at.length === 2 ||
      at.slice(2).some((part) => names.includes(String(part)))
    );
  }
  if (section !== at[0]) return section === "excludes" || section === "env_file";
  const service = String(name);
  if (section !== "events" && ![service, ...(NEW_SERVICES[service] ?? [])].includes(String(at[1])))
    return false;
  if (section !== "services") return true;
  const own = rest[0] === "overrides" || rest[0] === "services" ? rest.slice(1) : rest;
  // It is above the service only when the setting itself is gone.
  if (at.length === 2)
    return !(
      own.length === 1 &&
      [String(own[0]), ...(NEW_NAMES[String(own[0])] ?? [])].some(
        (key) => valueAt(fragment, [...place, key]) !== undefined,
      )
    );
  return at[2] === own[0] || (NEW_NAMES[String(own[0])] ?? []).includes(String(at[2]));
};

const valueAt = (value: unknown, path: Path): unknown =>
  path.reduce<unknown>((parent, key) => {
    const { _tag, value: overriding } = mapping(parent);
    const current = _tag === "LandofileOverride" ? overriding : parent;
    return Array.isArray(current) ? current[Number(key)] : mapping(current)[key];
  }, value);

/** The routes the app's files list, as `host:port/path`. */
const writtenRoutes = (files: Readonly<Record<string, unknown>>): readonly string[] => {
  let proxy: Readonly<Record<string, readonly string[]>> = {};
  for (const file of Object.values(files).map(mapping)) {
    // An empty one takes away what the files below it wrote.
    if (file.proxy === null) proxy = {};
    for (const [name, routes] of Object.entries(mapping(file.proxy)))
      proxy = {
        ...proxy,
        [name]: Array.isArray(routes) ? [...(proxy[name] ?? []), ...routes.map(String)] : [],
      };
  }
  return Object.values(proxy).flat();
};

/**
 * Whether a converted route is the one written as `host:port/path`. One without a port, or with port 80, can
 * have the port it reached, unless the app writes a route to that one too.
 */
const isRoute = (written: string, route: unknown, all: readonly string[]): boolean => {
  const partsOf = (text: string) => {
    const [, host = "", port = "80", path = ""] = /^([^:/]+)(?::(\d+))?(\/.*)?$/u.exec(text) ?? [];
    return { host, port, path: path.replace(/\/$/u, "") };
  };
  const { host, port, path } = partsOf(written);
  const { hostname, endpoint, pathPrefix = "" } = mapping(route);
  const reached = String(endpoint ?? 80);
  const isOther = all
    .map(partsOf)
    .some((other) => other.host === host && other.path === path && other.port === reached);
  return (
    hostname === host &&
    String(pathPrefix).replace(/\/$/u, "") === path &&
    (reached === port || ((port === "80" || endpoint === undefined) && !isOther))
  );
};

/**
 * Every service that something in the converted app names and the app doesn't have. phpMyAdmin can also look
 * for a database on another machine, or for the one Lando 3 always looked for, which a note says.
 */
const missingServices = (
  files: Readonly<Record<string, unknown>>,
  document: unknown,
  notes: readonly string[],
): readonly string[] => {
  const { services, tooling, events } = mapping(document);
  const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
  const runs = (where: string, steps: unknown) =>
    list(steps).map((step) => [where, mapping(step).service] as const);
  const uses: readonly (readonly [string, unknown])[] = [
    ...Object.entries(mapping(tooling)).flatMap(([name, value]) => {
      const task = mapping(value);
      if (task.disabled === true) return [];
      const steps = runs(`tooling.${name}`, [task, ...list(task.cmds)]);
      const chosen = steps.flatMap(([where, service]) => {
        const flag = String(service).startsWith(":")
          ? mapping(task.flags)[String(service).slice(1)]
          : undefined;
        return flag === undefined ? [] : [[where, mapping(flag).default] as const];
      });
      return [...steps, ...chosen];
    }),
    ...Object.entries(mapping(events)).flatMap(([event, steps]) => runs(`events.${event}`, steps)),
    ...Object.entries(mapping(services)).flatMap(([name, value]) => {
      const { backend, depends_on: dependencies, hosts, mailFrom } = mapping(value);
      return [
        backend,
        ...(Array.isArray(dependencies) ? dependencies : Object.keys(mapping(dependencies))),
        ...list(hosts).filter(
          (host) =>
            Object.values(files).some(
              (file) => mapping(mapping(file).services)[String(host)] !== undefined,
            ) && !notes.some((note) => note.includes(`${name} looks for a service called ${host}`)),
        ),
        ...list(mailFrom),
      ].map((other) => [`services.${name}`, other] as const);
    }),
  ];
  // A service with nothing but routes is one that only a route names.
  const routedOnly = Object.entries(mapping(services)).flatMap(([name, service]) =>
    Bun.deepEquals(Object.keys(mapping(service)), ["routes"])
      ? [`routes name ${name}, which the app doesn't have`]
      : [],
  );
  const missing = uses.flatMap(([where, name]) =>
    typeof name !== "string" ||
    name.startsWith(":") ||
    name.includes("{{") ||
    mapping(services)[name] !== undefined
      ? []
      : [`${where} names ${name}, which the app doesn't have`],
  );
  return [...routedOnly, ...missing];
};

/** Whether a converted file has the route, at any recipe option. */
const hasRoute = (fragment: unknown, written: string, all: readonly string[]): boolean => {
  const { services, variants } = mapping(fragment);
  return [
    services,
    ...(Array.isArray(variants) ? variants.map((variant) => mapping(mapping(variant).config).services) : []),
  ]
    .flatMap((defined) => Object.values(proxyOf(defined)).flat())
    .some((route) => isRoute(written, route, all));
};

/** A route without its path, and without the port Lando 3 used anyway. */
const addressOf = (route: string): string => route.replace(/\/.*$/u, "").replace(/:80$/u, "");
const namedAddresses = (notes: readonly string[]): ReadonlySet<string> =>
  new Set(notes.flatMap((note) => note.split(/[\s,]+|\.(?=\s|$)/u).map(addressOf)));

/** Routes the app's files list that the converted app doesn't have and no note names. */
const lostRoutes = (
  files: Readonly<Record<string, unknown>>,
  document: unknown,
  diagnostics: readonly ConfigTranslateDiagnostic[],
): readonly string[] => {
  const kept = Object.values(proxyOf(mapping(document).services)).flat();
  const written = writtenRoutes(files);
  const words = namedAddresses(diagnostics.map(({ message }) => message));
  return [...new Set(written)]
    .filter((route) => !kept.some((other) => isRoute(route, other, written)) && !words.has(addressOf(route)))
    .map((route) => `lost without a note: ${route}`);
};

/** The recipe the last file to name one names. */
const recipeOf = (files: Readonly<Record<string, unknown>>): string =>
  String(Object.values(files).reduce<unknown>((last, file) => mapping(file).recipe ?? last, undefined));

/** Whether an app's routes stand alone where Lando 3 added them to the address its recipe has, and no note says so. */
const lostRecipeAddress = (document: unknown, notes: readonly string[]): readonly string[] => {
  const { recipe, services } = mapping(document);
  const served = Object.values(mapping(services)).flatMap((service) => listOf(mapping(service).routes));
  const { appserver } = proxyOf(services);
  return mapping(recipe).id === undefined ||
    appserver === undefined ||
    served.some((route) => isDefaultRoute(route) || String(mapping(route).hostname) === "app.lndo.site") ||
    notes.some(
      (note) => note.includes("no address with via: cli") || namedAddresses([note]).has("app.lndo.site"),
    )
    ? []
    : ["lost the recipe's address"];
};

/** What the last file's notes say that the converted app shows is not so. */
const falseNotes = (
  files: Readonly<Record<string, unknown>>,
  document: unknown,
  notes: readonly string[],
): readonly string[] => {
  const written = writtenRoutes(files);
  const { services } = mapping(document);
  const routes = Object.values(proxyOf(services)).flat();
  const recipe = recipeOf(files);
  const drupalKeys = [
    ...(recipe.startsWith("drupal") ? ["drush_uri"] : []),
    ...(["drupal7", "drupal8"].includes(recipe) ? ["drush"] : []),
  ];
  return notes.filter((note) => {
    if (drupalKeys.some((key) => note.includes(`did nothing with config.${key},`))) return true;
    const [, kept = ""] = /([^.]*(?:\.[^\s.][^.]*)*) (?:stays?|still set)\b/u.exec(note) ?? [];
    const [, gone = ""] = /Removed the routes? (.*?) under/u.exec(note) ?? [];
    return (
      [...kept.matchAll(/services\.([\w-]+)/gu)].some(
        ([, name = ""]) => mapping(services)[name] === undefined,
      ) ||
      gone
        .split(/, and |, | and /u)
        .some((route) => route !== "" && routes.some((one) => isRoute(route, one, written)))
    );
  });
};

/** Whether the list item at `place` is the one the file wrote. Conversion can also put its comment on the list. */
const isSameItem = (
  item: unknown,
  output: ConfigTranslateOutput | undefined,
  { place, routes }: { readonly place: Path; readonly routes: readonly string[] },
): boolean => {
  const index = place.findLastIndex((key) => typeof key === "number");
  // Another item can take the place of one that Lando 4 has no use for.
  if (place.includes("mailFrom")) return true;
  if (typeof item !== "string" || index < (place[0] === "variants" ? 2 : 0)) return true;
  if (place.includes("routes"))
    return isRoute(item, valueAt(output?.fragment, place.slice(0, index + 1)), routes);
  // Escaping can change the rest, and a route becomes a mapping.
  const [text = ""] = /[\w.*-]+/u.exec(item) ?? [];
  return JSON.stringify(valueAt(output?.fragment, place.slice(0, index + 1)) ?? null).includes(text);
};

/** The recipe option each `config` key of the test app sets, where there is one. */
const OPTIONS: Readonly<Record<string, string>> = {
  composer_version: "composer",
  database: "database",
  php: "php",
  via: "webserver",
  webroot: "webroot",
};

/** Where the setting at `from` is in the output under its own name, or undefined when it became something else. */
const ownPlaces = (from: Path, output: ConfigTranslateOutput | undefined): readonly Path[] => {
  const [section = "", name = "", field, ...rest] = from;
  const own =
    field === undefined ? [] : field === "overrides" || field === "services" ? rest : [field, ...rest];
  const isRenamed = section === "services" || section === "proxy";
  const paths: readonly Path[] =
    section === "config"
      ? [["recipe", "options", OPTIONS[name] ?? "none"]]
      : from.length < 2 ||
          typeof from.at(-1) === "number" ||
          (isRenamed && field !== undefined && own.length === 0)
        ? []
        : isRenamed
          ? (mapping(mapping(output?.fragment).services)[name] === undefined
              ? [name, ...(NEW_SERVICES[name] ?? [])]
              : [name]
            ).map((service) =>
              section === "proxy" ? ["services", service, "routes", ...own] : [section, service, ...own],
            )
          : [from];
  const variants = mapping(output?.fragment).variants;
  const bases: readonly Path[] = [
    [],
    ...(Array.isArray(variants) ? [...variants.keys()] : []).map((index) => ["variants", index, "config"]),
  ];
  return bases.flatMap((base) =>
    paths
      .map((path) => [...base, ...path])
      .filter((path) => {
        const value = valueAt(output?.fragment, path);
        return value !== undefined && mapping(value)._tag !== "LandofileReset";
      }),
  );
};

/** `undefined` for no value, and the kind of a merge directive. */
const tagOf = (value: unknown): string | undefined =>
  value === undefined ? undefined : String(mapping(value)._tag ?? "value");

const AT = /# at (\[.*\])$/u;
/** Comments of `files` that an output lost, wrote twice, or put on another setting. */
const misplacedComments = (
  files: Files,
  { outputs, deleted, diagnostics, texts }: Conversion,
): readonly string[] =>
  Object.entries(files).flatMap(([file, text]) => {
    const output = outputs.find(
      ({ targetLayer }) => convertedFileName(targetLayer) === file.replace(".recipe.", ".dist."),
    );
    // Lando 4 reads this file as it is, so conversion left it alone.
    if (output === undefined && texts[file] === undefined && !deleted.includes(file)) return [];
    const placed = (output?.layout ?? []).flatMap(({ path, above = [], inline, below = [] }) =>
      [...above, ...(inline === undefined ? [] : [inline]), ...below].map((line) => ({ line, path })),
    );
    const routes = writtenRoutes({ file: Bun.YAML.parse(text) });
    const written = output === undefined ? "" : (texts[convertedFileName(output.targetLayer)] ?? "");
    return text.split("\n").flatMap((row) => {
      const [line, json] = AT.exec(row) ?? [];
      if (line === undefined || json === undefined) return [];
      const from: Path = JSON.parse(json);
      const isDropped = diagnostics.some(
        ({ kind, sourceId, keyPath }) =>
          kind === "dropped" &&
          sourceId === file &&
          keyPath.length > 0 &&
          keyPath.every((key, index) => key === from[index]),
      );
      const item = valueAt(Bun.YAML.parse(text), from);
      const own = ownPlaces(from, output);
      const places = placed.filter((entry) => entry.line === line);
      const count = written.split("\n").filter((other) => other.trim().endsWith(line)).length;
      const isRouteGone =
        from[0] === "proxy" && typeof item === "string" && !hasRoute(output?.fragment, item, routes);
      if (places.length === 0) return isDropped || isRouteGone ? [] : [`${file} ${line}: lost`];
      if (places.length > 1 || count !== 1) return [`${file} ${line}: ${count} times`];
      return places.flatMap(({ path }) =>
        // What conversion wrote for a variant, or for the service that took over, isn't the author's setting.
        (path.length < 2 ||
          own.length === 0 ||
          [undefined, "LandofileReset"].includes(tagOf(valueAt(output?.fragment, path))) ||
          own.some((expected) => Bun.deepEquals(expected, path))) &&
        belongs(from, path, output?.fragment) &&
        isSameItem(item, output, { place: path, routes })
          ? []
          : [`${file} ${line}: on ${JSON.stringify(path)}`],
      );
    });
  });

const describe = ({ kind, keyPath, message }: ConfigTranslateDiagnostic): string =>
  `[${kind}] ${keyPath.join(".")}: ${message}`;

/** A refusal has to name something the author wrote. */
const unclearRefusal = (files: Readonly<Record<string, unknown>>, result: Conversion | string) => {
  if (typeof result === "string") {
    const isAuthored = (word: string) =>
      word.includes(".") && Object.values(files).some((file) => valueAt(file, word.split(".")) !== undefined);
    return result.split(/[\s,]/u).some(isAuthored) ? [] : [`failed: ${result}`];
  }
  return result.diagnostics.flatMap((diagnostic) =>
    diagnostic.kind === "unsupported" &&
    (diagnostic.keyPath.length === 0 ||
      valueAt(files[diagnostic.sourceId], diagnostic.keyPath.map(String)) === undefined)
      ? [`refused without a key of the app: ${describe(diagnostic)}`]
      : [],
  );
};
const isRefused = (result: Conversion | string): result is string =>
  typeof result === "string" || result.diagnostics.some(({ kind }) => kind === "unsupported");

/** The app as Lando 4 reads it, and what lint finds wrong with it. */
const evaluate = async (
  app: string,
): Promise<{ readonly document: unknown; readonly errors: readonly string[] }> => {
  const lint = await linter.lint(app);
  const errors = Result.isFailure(lint)
    ? [lint.failure.message]
    : lint.success.violations
        .filter(({ severity }) => severity === "error")
        .map(({ path, message }) => `${path.join(".")}: ${message}`);
  const loaded = await Effect.runPromise(
    loadLandofileLayers(app, join(app, ".lando.yml")).pipe(Effect.result),
  );
  const document = Result.isSuccess(loaded)
    ? JSON.parse(
        JSON.stringify(loaded.success.document)
          .replaceAll(app, "<app>")
          // Two spellings of one service.
          .replaceAll(/services\[\\"(\w+)\\"\]/gu, "services.$1"),
      )
    : undefined;
  return { document, errors: errors.map((error) => error.replaceAll(app, "<app>")) };
};

/** What two conversions of the same app may order differently without a difference. */
const comparable = (document: unknown): unknown => {
  const { services, tooling, recipe, ...rest } = mapping(document);
  const proxy = proxyOf(services);
  const database = String(mapping(mapping(services).database).type);
  // The option means nothing beside a database the recipe doesn't offer.
  const isUnread = /^(?:mongodb|mssql|compose)\b/u.test(database);
  const { options, ...named } = mapping(recipe);
  return {
    ...rest,
    recipe: { ...named, options: { ...mapping(options), ...(isUnread ? { database: undefined } : {}) } },
    tooling: Object.fromEntries(
      Object.entries(mapping(tooling))
        .filter(([, task]) => mapping(task).disabled !== true)
        .map(([name, task]) => [name, plainTask(task)]),
    ),
    services: alike(mapping(services), proxy),
    // Routes rank by hostname and path.
    proxy: Object.fromEntries(
      Object.entries(proxy).map(([service, routes]) => [
        service,
        routesOf(mapping(services)[service], routes),
      ]),
    ),
  };
};

/** Notes any service gets, which name it without saying what a file changed. */
const ALWAYS_SAID = /home directory across rebuilds|^Build hooks were split/u;

/** The URL of a site's Drush, in an app where an earlier file or none named a Drupal recipe. */
const LEFT_DRUSH_URI =
  /\.environment(?:\.DRUSH_OPTIONS_URI: "[^"]*"|: \{"DRUSH_OPTIONS_URI":"[^"]*"\}) instead of undefined$/u;

const isSameUrl = (values: string): boolean => {
  const [left, right] = values
    .replaceAll('services[\\"appserver-nginx\\"].url', "services.appserver.url")
    .split(" instead of ");
  return left === right;
};

/** Whether PHP gets one MySQL client, which one conversion writes and Lando 4 picks for the other. */
const isSameClient = (values: string, ...documents: readonly unknown[]): boolean => {
  const chosen = documents.map((document) => {
    const [only, ...others] = Object.values(mapping(mapping(document).services)).flatMap((service) => {
      const { image, type } = mapping(service);
      if (!/^mysql(?::|$)/u.test(String(type))) return [];
      return [/^mysql:(\d+\.\d+)/u.exec(String(image)) ?? /^mysql:(\d+\.\d+)$/u.exec(String(type))];
    });
    return others.length > 0 || !only ? undefined : `"mysql:${only[1]}"`;
  });
  const written = values.split(" instead of ");
  return (
    written.includes("undefined") &&
    written.every((value, index) =>
      value === "undefined" ? written.includes(chosen[index] ?? "none") : true,
    )
  );
};

/** Whether the routes are only gone, and notes name the address of each. */
const areLostWithNotes = (values: string, notes: readonly string[]): boolean => {
  const named = namedAddresses(notes);
  return (
    values.startsWith("undefined instead of ") &&
    [...values.matchAll(/"hostname\\":\\"([^"\\]+)/gu)].every(([, hostname = ""]) =>
      [...named].some((address) => address.replace(/:\d+$/u, "") === hostname),
    )
  );
};

/** Whether a note names the setting, or the service or task that has it. */
const isNamed = (path: string, notes: readonly string[]): boolean => {
  const [section, name, setting] = path.split(".");
  // An empty section says so for everything it held, and nothing else gave the service that port.
  if (
    (section === "proxy" || setting === "port" || setting === "routes") &&
    notes.some((note) => note.includes(" proxy is empty here"))
  )
    return true;
  // It signs in to the database, whose type is a difference itself.
  if (path === "services.pma.creds.password" && isNamed("services.database.type", notes)) return true;
  // A Composer that the PHP version of its file can't run, which a later file changes.
  if (/\.composer$/u.test(path) && notes.some((note) => note.includes("; conversion selects major")))
    return true;
  // Notes name a route by the service that has it now.
  if (section === "proxy" && isNamed(["services", name, "routes"].join("."), notes)) return true;
  // Lando 3 called a mean app's server appserver.
  if (name === "api" && isNamed([section, "appserver", setting].join("."), notes)) return true;
  // A web server that comes back with another file gets a name of its own.
  if (
    (name === "web" || name === "edge") &&
    ["appserver-nginx", "appserver_nginx"].some((other) =>
      isNamed([section, other, setting].join("."), notes),
    )
  )
    return true;
  // Its `config` files became mounts.
  if (setting === "mounts" && isNamed([section, name, "config"].join("."), notes)) return true;
  const [whole, part] = [`${section}.${name}`, `${section}.${name}.${setting}`];
  return notes.some((note) =>
    note
      .split(/[\s,]/u)
      .map((word) => word.replace(/[.:]$/u, ""))
      .some((word) =>
        [whole, part].some(
          (named, index) =>
            word === named || ((index === 1 || setting === undefined) && word.startsWith(`${named}.`)),
        ),
      ),
  );
};

/** Everything wrong with how an app converts. An app that is refused for a clear reason has nothing wrong. */
export const checkApp = async (
  app: Readonly<Record<string, unknown>>,
): Promise<{ readonly converts: boolean; readonly problems: readonly string[] }> => {
  const files: Files = Object.fromEntries(Object.entries(app).map(([name, file]) => [name, annotated(file)]));
  const root = await mkdtemp(join(tmpdir(), "lando3-app-"));
  const folder = async (name: string) => {
    const path = join(root, name);
    for (const file of PROJECT_FILES) {
      await mkdir(dirname(join(path, file)), { recursive: true });
      await Bun.write(join(path, file), "FROM scratch\n");
    }
    await Bun.write(join(path, ".env"), "A=b\n");
    return path;
  };
  try {
    const together = await folder("together");
    await Promise.all(Object.entries(files).map(([name, text]) => Bun.write(join(together, name), text)));
    const full = await convertIn(together);

    const apart = await folder("apart");
    const notes: string[] = [];
    const leftAlone: string[] = [];
    let lastNotes: readonly string[] = [];
    let refusal: Conversion | string | undefined;
    // Conversion writes a recipe file and a dist file as one, so they go together.
    const steps = Map.groupBy(Object.entries(files), ([name]) => name.replace(".recipe.", ".dist."));
    for (const step of steps.values()) {
      for (const [name, text] of step) await Bun.write(join(apart, name), text);
      const converted = await convertIn(apart);
      if (isRefused(converted)) {
        refusal = converted;
        break;
      }
      const { diagnostics, leftAlone: errors = [] } = converted as Conversion;
      leftAlone.push(...errors);
      lastNotes = diagnostics.map(({ keyPath, message }) => `${keyPath.slice(0, 3).join(".")}: ${message}`);
      for (const { kind, keyPath, message, remediation } of diagnostics)
        if (
          (kind === "needs-review" || kind === "dropped") &&
          !ALWAYS_SAID.test(message) &&
          !message.includes("so there is nothing to convert")
        )
          notes.push(`${keyPath.slice(0, 3).join(".")} ${message} ${remediation}`);
    }

    if (isRefused(full) || typeof full === "string") {
      // A later file can take away what makes all of them together impossible. Then it has to work, or say so.
      const isSaid = lastNotes.some((note) => note.includes("The app doesn't pass lint"));
      const errors = refusal === undefined && !isSaid ? (await evaluate(apart)).errors : [];
      return {
        converts: false,
        problems: [...unclearRefusal(app, full), ...errors.map((error) => `lint file by file: ${error}`)],
      };
    }
    const problems = [
      ...misplacedComments(files, full).map((problem) => `comment: ${problem}`),
      ...leftAlone.map((error) => `left alone: ${error}`),
    ];
    const again = await convertIn(together);
    if (typeof again === "string" || Object.keys(again.texts).length > 0)
      problems.push(`second run: ${typeof again === "string" ? again : Object.keys(again.texts).join(", ")}`);
    const whole = await evaluate(together);
    problems.push(...whole.errors.map((error) => `lint: ${error}`));
    if (whole.document !== undefined)
      problems.push(
        ...lostRecipeAddress(
          whole.document,
          full.diagnostics.map(({ message }) => message),
        ),
        ...missingServices(
          app,
          whole.document,
          full.diagnostics.map(({ message }) => message),
        ),
      );
    if (whole.document !== undefined)
      problems.push(...lostRoutes(app, whole.document, full.diagnostics).map((route) => `route ${route}`));
    // A file can need another one, such as the one that names the recipe.
    if (refusal !== undefined)
      problems.push(...unclearRefusal(app, refusal).map((reason) => `file by file: ${reason}`));
    else {
      const layered = await evaluate(apart);
      problems.push(...layered.errors.map((error) => `lint file by file: ${error}`));
      if (layered.document !== undefined) {
        problems.push(
          ...missingServices(app, layered.document, notes).map((missing) => `file by file: ${missing}`),
        );
        problems.push(...falseNotes(app, layered.document, lastNotes).map((note) => `false note: ${note}`));
      }
      if (layered.document !== undefined && whole.document !== undefined)
        problems.push(
          ...differences(comparable(layered.document), comparable(whole.document))
            .filter(
              ([path = "", values = ""]) =>
                !isNamed(path, notes) &&
                // Only Drush reads this, and a lamp app has none unless its author added it.
                !(recipeOf(app) === "lamp" && LEFT_DRUSH_URI.test(`${path}: ${values}`)) &&
                !(
                  path === "recipe.options.php" && notes.some((note) => note.includes("names no PHP version"))
                ) &&
                // Without PHP the option means nothing, and that a service has another type is a difference itself.
                !(
                  path === "recipe.options.php" &&
                  ![layered.document, whole.document].every(
                    (document) => phpServices(mapping(document).services).length > 0,
                  )
                ) &&
                // An app with a Drush task of its own gets no part of the recipe's.
                path !== "tooling.drush.description" &&
                !(path.startsWith("proxy.") && areLostWithNotes(values, notes)) &&
                // The recipe's address is back without the same one of the app's own, which a note names.
                !(
                  /^services\.[\w-]+\.routes$/u.test(path) &&
                  values.endsWith("instead of undefined") &&
                  [...namedAddresses(notes)].some((address) => /^app\.lndo\.site(?::\d+)?$/u.test(address))
                ) &&
                // No senders means every PHP service, and that one of them has another type is a difference itself.
                !(
                  path.endsWith(".mailFrom") &&
                  /^(?:undefined instead of false|false instead of undefined)$/u.test(values) &&
                  ![layered.document, whole.document].every(
                    (document) => phpServices(mapping(document).services).length > 0,
                  )
                ) &&
                !(path.endsWith(".dbClient") && isSameClient(values, layered.document, whole.document)) &&
                // Over a file already converted, nothing says that this Mailpit was MailHog.
                !/^services\.hog\.(?:image|command|entrypoint)$/u.test(path) &&
                // Tasks read the URL of the web server that a note says stays or goes.
                !(notes.some((note) => note.includes("services.appserver-nginx")) && isSameUrl(values)) &&
                // A step that a file dropped, with a note, needs no PATH.
                !(
                  path.includes(".environment") &&
                  values.includes('"/app/') &&
                  notes.some((note) => note.includes("brackets no tooling task"))
                ) &&
                // Where nothing runs a command, a PATH too many changes nothing.
                !(path.endsWith(".environment.PATH") && values.endsWith("instead of undefined")) &&
                !/^\{"PATH":"[^"]*"\} instead of undefined$/u.test(values),
            )
            .map((difference) => `file by file: ${difference.join(": ")}`),
        );
    }
    return { converts: true, problems };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};
