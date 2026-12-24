/**
 * Converting a later Lando 3 file over an app that is already Lando 4 must not lose a setting.
 *
 * Each case converts the file that names the recipe, then one with a single Lando 3 setting above it, and
 * compares the resolved app with a full conversion of both. A setting that does not end up the same needs a
 * diagnostic at its own key, or must stop the conversion. Both apps are compared again after changing each
 * option that turns a part of the recipe on or off.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeConfigTranslators } from "@lando/lando3";
import { loadLandofileLayers } from "@lando/landofile/service";
import { isPlainRecord } from "@lando/sdk/landofile";
import type {
  ConfigTranslateDiagnostic,
  ConfigTranslateOutput,
  RecipeOptionType,
  RecipeOptionValue,
} from "@lando/sdk/schema";
import { serviceTypeFacts } from "@lando/service-lando";
import { Effect, Result } from "effect";
import { loadLando3TranslatorPorts } from "../../src/recipes/lando3-ports.ts";
import {
  convertedFileName,
  emitConverted,
  legacyDocumentSet,
  makeCorpusHarness,
} from "./lando3-corpus-fixture.ts";

type Files = Readonly<Record<string, string>>;
type Path = readonly (string | number)[];

const ports = await loadLando3TranslatorPorts(serviceTypeFacts, undefined, {});
const loader = makeConfigTranslators(ports).get("lando3");
if (loader === undefined) throw new Error("Missing production lando3 translator");
const translator = await loader();

let root = "";
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "lando3-layered-"));
});
afterAll(() => rm(root, { recursive: true, force: true }));

interface Conversion {
  readonly outputs: readonly ConfigTranslateOutput[];
  readonly diagnostics: readonly ConfigTranslateDiagnostic[];
}

/** Convert the Lando 3 files over the ones already converted. `undefined` when the conversion is refused. */
const convert = async (
  files: Files,
  established: readonly ConfigTranslateOutput[] = [],
): Promise<Conversion | undefined> => {
  const lando4: Files = Object.fromEntries(
    established.map(({ targetLayer, fragment }) => [
      convertedFileName(targetLayer),
      Result.getOrThrow(emitConverted(fragment)),
    ]),
  );
  const result = await Effect.runPromise(
    translator
      .translate({
        ...legacyDocumentSet(
          Object.entries({ ...files, ...lando4 }).map(([name, text]) => ({
            sourceId: name,
            name,
            bytes: new TextEncoder().encode(text),
          })),
        ),
        currentLowerV4Fragments: established.map(({ targetLayer, fragment }) => ({
          layerId: targetLayer,
          fragment,
        })),
      })
      .pipe(Effect.result),
  );
  if (Result.isFailure(result) || result.success.diagnostics.some(({ kind }) => kind === "unsupported"))
    return undefined;
  return result.success;
};

type Converted = Pick<ConfigTranslateOutput, "targetLayer"> & { readonly fragment: unknown };

const load = async (outputs: readonly Converted[]): Promise<unknown> => {
  const app = await mkdtemp(join(root, "app-"));
  await Promise.all(
    outputs.map(({ targetLayer, fragment }) =>
      Bun.write(join(app, convertedFileName(targetLayer)), Result.getOrThrow(emitConverted(fragment))),
    ),
  );
  const { document } = await Effect.runPromise(loadLandofileLayers(app, join(app, ".lando.yml")));
  const loaded = mapping(JSON.parse(JSON.stringify(document).replaceAll(app, "<app>")));
  // Routes rank by hostname and path, so their order in the list means nothing.
  const proxy = Object.entries(mapping(loaded.proxy)).map(([service, routes]) => [
    service,
    Array.isArray(routes)
      ? routes.toSorted((left, right) => Bun.inspect(left).localeCompare(Bun.inspect(right)))
      : routes,
  ]);
  return { ...loaded, proxy: Object.fromEntries(proxy) };
};

const mapping = (value: unknown): Readonly<Record<string, unknown>> => (isPlainRecord(value) ? value : {});

type Change = readonly [option: string, value: RecipeOptionValue];
/** For each recipe, one value for every condition its variants have. */
const CHANGES: Readonly<Record<string, readonly Change[]>> = {
  lamp: [["composer", false]],
  joomla: [["composer", false]],
  backdrop: [["composer", false]],
  laravel: [
    ["worker", true],
    ["scheduler", true],
    ["database", "sqlite"],
  ],
  wordpress: [
    ["cron", true],
    ["redis", true],
  ],
  drupal: [
    ["webserver", "apache"],
    ["webserver", "nginx"],
    ["cron", true],
    ["testing", true],
  ],
  mean: [["redis", true]],
};

/** The converted files after `lando app:config:set recipe.options.<name>`, which edits the last file with it. */
const withOption = (
  outputs: readonly Converted[],
  recipe: string,
  [name, value]: Change,
): readonly Converted[] | undefined => {
  const recipeIn = (output: Converted | undefined) => mapping(mapping(output?.fragment).recipe);
  const naming = outputs.findLast((output) => recipeIn(output).id !== undefined);
  if (naming === undefined || recipeIn(naming).id !== recipe) return undefined;
  const file = outputs.findLast((output) => Object.hasOwn(mapping(recipeIn(output).options), name)) ?? naming;
  const { options, ...rest } = recipeIn(file);
  const next = { ...rest, options: { ...mapping(options), [name]: value } };
  return outputs.map((output) =>
    output === file ? { ...output, fragment: { ...mapping(output.fragment), recipe: next } } : output,
  );
};

interface Snippet {
  /** The Lando 3 settings, one flow mapping per file. */
  readonly yaml: string;
  readonly key: Path;
  /** What the recipe file already says, or nothing at all, so there is nothing to report. */
  readonly same?: true;
}

const at = (key: string, value: string): Snippet => {
  const path = key.split(".");
  return { yaml: path.reduceRight((child, name) => `{${name}: ${child}}`, value), key: path };
};

const otherValues = (type: RecipeOptionType, established: unknown): readonly unknown[] => {
  switch (type.kind) {
    case "boolean":
      return [!established];
    case "enum":
      return type.values.filter((value) => value !== established).slice(0, 1);
    case "optional":
      return otherValues(type.inner, established);
    default:
      return ["elsewhere"];
  }
};

const legacyKey = (recipe: string, option: string): string =>
  option === "webserver" && recipe === "drupal" ? "via" : option === "composer" ? "composer_version" : option;

/** Every option of the recipe: another value, a value it rejects, no value, and the one it already has. */
const optionSnippets = (recipe: string, established: Conversion): readonly Snippet[] => {
  const options: Readonly<Record<string, unknown>> = Object.assign(
    {},
    ...established.outputs.map(({ fragment }) => mapping(mapping(mapping(fragment).recipe).options)),
  );
  return Object.entries(ports.recipeOptions.get(recipe)?.optionTypes ?? {}).flatMap(([option, type]) => {
    const key = `config.${legacyKey(recipe, option)}`;
    return [
      ...otherValues(type, options[option]).map((value) => at(key, JSON.stringify(value))),
      at(key, '"not a value!"'),
      at(key, "null"),
      { ...at(key, JSON.stringify(options[option])), same: true as const },
    ];
  });
};

const SHARED: readonly Snippet[] = [
  at("recipe", "pantheon"),
  at("recipe", "drupal7"),
  at("recipe", "null"),
  at("recipe", "[lamp]"),
  at("config", "null"),
  at("config", "[]"),
  at("config.nope", "1"),
  at("config.database", '"mysql:8.4"'),
  at("config.defaultFiles", "{php: php.ini}"),
  at("config.config", "null"),
  at("config.config.database", "conf/my.cnf"),
  at("config.config.nope", "x"),
  at("config.services.database.portforward", "13306"),
  at("config.services.worker", '{type: "node:24"}'),
  at("config.tooling.hi", "{service: appserver, cmd: echo hi}"),
  at("services", "null"),
  at("services.appserver", "null"),
  at("services.appserver.overrides.environment", "{FOO: low}"),
  at("services.appserver.overrides.environment", '["FOO=low"]'),
  at("services.appserver.overrides.environment", "null"),
  at("services.appserver.build", "[echo build]"),
  at("services.appserver.nope", "1"),
  at("services.appserver.overrides", "null"),
  at("services.appserver.overrides.volumes", '["./low:/low"]'),
  at("services.appserver.overrides.ports", '["8088:80"]'),
  { ...at("services.appserver.overrides.depends_on", "[database]"), same: true },
  at("services.extra.overrides.depends_on", "[appserver]"),
  at("services.appserver.run", "[echo run]"),
  at("services.appserver.run_as_root", "[echo run]"),
  at("services.appserver.build_as_root", "[echo build]"),
  at("services.database", "null"),
  at("services.database", "false"),
  at("services.database.type", '"mysql:9.7"'),
  at("services.database.portforward", "13306"),
  at("services.database.overrides.environment", "{FOO: low}"),
  at("services.nobody.overrides.environment", "{FOO: low}"),
  at("services.extra", '{type: "node:24", overrides: {environment: {FOO: low}}}'),
  at("proxy", "null"),
  at("proxy.appserver", "null"),
  at("proxy.appserver", "[low.lndo.site]"),
  at("proxy.extra", '["low.lndo.site:3000"]'),
  at("tooling", "null"),
  at("tooling.hi", "{service: appserver, cmd: echo low}"),
  at("tooling.hi", "{description: Low}"),
  at("tooling.hi", "false"),
  at("tooling.hi", "null"),
  at("events", "null"),
  at("events.post-start", "[echo low]"),
  at("events.post-start", "[{appserver: echo low}]"),
  at("events.post-start", "null"),
  at("events.pre-hi", "[echo low]"),
  at("env_file", "[low.env]"),
  at("nope", "1"),
];
const PHP: readonly Snippet[] = [
  at("config.build_root", "[echo root]"),
  at("config.build", "[echo build]"),
  at("config.run_root", "[echo run]"),
  at("config.composer", '{phpunit/phpunit: "^11"}'),
  at("config.composer", "nothing"),
  at("config.composer_version", '"1"'),
  at("config.composer_version", '"2.2-latest"'),
  at("config.composer_version", "false"),
  at("config.via", "nginx"),
  at("config.via", "apache"),
  at("config.xdebug", "true"),
  at("config.webroot", "elsewhere"),
  at("config.config.php", "conf/php.ini"),
  at("config.config.server", "conf/server.conf"),
  at("config.config.vhosts", "conf/site.conf"),
  at("config.proxy.appserver", "[low.lndo.site]"),
  at("config.proxyService", "appserver"),
  at("services.appserver.composer_version", '"2.7.7"'),
  at("services.appserver.composer_version", '"1"'),
  at("services.appserver.composer_version", "false"),
  at("services.appserver.composer", '{phpunit/phpunit: "^11"}'),
  at("services.appserver.type", '"php:8.2"'),
  // An app already behind nginx has the service this asks for.
  { ...at("services.appserver.via", "nginx"), same: true },
  at("services.appserver.webroot", "elsewhere"),
  at("services.appserver.xdebug", "true"),
  at("services.appserver_nginx", "null"),
  at("services.appserver_nginx.overrides.environment", "{FOO: low}"),
  at("services.appserver_nginx.overrides.environment", '["FOO=low"]'),
  at("proxy.appserver_nginx", "[low.lndo.site]"),
  at("tooling.composer", "{description: Low}"),
  at("tooling.composer", "false"),
  at("tooling.nginx", "{service: appserver_nginx, cmd: nginx -t}"),
  at("events.pre-composer", "[{appserver: echo low}]"),
  at("events.post-start", "[{appserver: echo a}, {appserver_nginx: nginx -t}]"),
];
const CACHE = [at("config.cache", '"redis:7"'), at("config.cache", "nothing"), at("config.cache", "null")];

interface Recipe {
  readonly id: string;
  readonly configOnly?: true;
  readonly snippets: readonly Snippet[];
}
/** Recipes that share every code path but their config keys are covered by a few of them. */
const CONFIG = PHP.filter(({ key }) => key[0] === "config");
const recipes: readonly Recipe[] = [
  { id: "lamp", snippets: [...SHARED, ...PHP] },
  { id: "lemp", snippets: PHP },
  { id: "joomla", configOnly: true, snippets: CONFIG },
  { id: "laravel", configOnly: true, snippets: [...CONFIG, ...CACHE] },
  { id: "symfony", configOnly: true, snippets: [...CONFIG, ...CACHE] },
  { id: "wordpress", configOnly: true, snippets: [...CONFIG, at("config.version", '"2.9"')] },
  {
    id: "backdrop",
    configOnly: true,
    snippets: [...CONFIG, at("config.bee", '"1"'), at("config.drush", '"8"'), at("config.backdrush", '"1"')],
  },
  {
    id: "drupal",
    snippets: [
      ...SHARED,
      // Here via is an option of the recipe.
      ...PHP.filter(({ key }) => key.join(".") !== "config.via"),
      at("config.drush_uri", "https://low.lndo.site"),
      at("services.chrome.overrides.environment", "{FOO: low}"),
      at("tooling.phpunit", "{description: Low}"),
      at("events.post-phpunit", "[{appserver: echo a}, {appserver_nginx: nginx -t}]"),
    ],
  },
  {
    id: "mean",
    snippets: [
      ...SHARED,
      at("config.build", "[yarn]"),
      at("config.command", "npm run dev"),
      at("config.globals", '{pm2: "latest"}'),
      at("config.port", "8080"),
      at("config.ssl", "true"),
      at("services.appserver.port", "8080"),
      at("services.appserver.command", "npm run dev"),
      at("services.appserver.overrides.environment", '{PORT: "8080"}'),
      at("services.appserver.overrides.environment", '["PORT=8080"]'),
    ],
  },
];

const RICH = `config: {build: [echo high], xdebug: false}
services:
  appserver: {overrides: {environment: {FOO: high}}}
  database: {portforward: 3333}
  extra: {type: "node:24"}
proxy: {appserver: [high.lndo.site]}
tooling: {hi: {service: appserver, cmd: echo high}}
events: {post-start: [{appserver: echo high}]}
`;
const RICH_NGINX = `config: {via: nginx, testing: true}
services: {appserver_nginx: {overrides: {environment: {FOO: high}}}}
proxy: {appserver_nginx: [high.lndo.site]}
tooling: {nginx: {service: appserver_nginx, cmd: nginx -v}}
events: {post-start: [{appserver_nginx: nginx -v}]}
`;

const apps = recipes.flatMap(({ id, snippets, configOnly }) =>
  [
    // An app with settings of its own has more to lose, so the bare one has nothing to add.
    configOnly ? ["", ""] : [" with its own settings", RICH],
    ...(id === "drupal" ? [[" behind nginx", RICH_NGINX]] : []),
  ].map(([label = "", settings = ""]) => ({
    id,
    label: `${id}${label}`,
    recipe: `name: app\nrecipe: ${id === "drupal" ? "drupal11" : id}\n${settings}`,
    snippets: [
      { ...at("recipe", id === "drupal" ? "drupal11" : id), same: true as const },
      at("recipe", id === "lamp" ? "lemp" : "lamp"),
      ...snippets,
    ],
  })),
);

const LOCAL = ".lando.local.yml";

const startsWith = (path: Path, prefix: Path) => prefix.every((key, index) => path[index] === key);

const written = (outputs: readonly Converted[]) =>
  outputs.map(({ targetLayer, fragment }) => [targetLayer, fragment]);

/** The settings that neither took effect nor said why. */
const lostSettings = async ({ id, recipe, snippets }: (typeof apps)[number]) => {
  const established = await convert({ ".lando.yml": recipe });
  if (established === undefined) throw new Error("Expected the recipe file to convert.");
  const unchanged = await load(established.outputs);
  const lost: unknown[] = [];
  const options = mapping(mapping(mapping(unchanged).recipe).options);
  const changes = (CHANGES[id] ?? []).filter(([name, value]) => options[name] !== value);
  for (const { yaml, key, same } of [...snippets, ...optionSnippets(id, established)]) {
    const partial = await convert({ [LOCAL]: `${yaml}\n` }, established.outputs);
    if (partial === undefined) continue;
    expect(partial.outputs.filter(({ targetLayer }) => targetLayer !== "local")).toEqual([]);
    const reported = partial.diagnostics.some(
      ({ kind, sourceId, keyPath }) =>
        (kind === "dropped" || kind === "needs-review") && sourceId === LOCAL && startsWith(keyPath, key),
    );
    if (reported) continue;
    const outputs = [...established.outputs, ...partial.outputs];
    const app = await load(outputs);
    if (same !== true && Bun.deepEquals(app, unchanged)) lost.push({ yaml, silent: true });
    const full = await convert({ ".lando.yml": recipe, [LOCAL]: `${yaml}\n` });
    // A full conversion can refuse what this one can use, such as a service only the other file defines.
    if (full === undefined || Bun.deepEquals(written(outputs), written(full.outputs))) continue;
    const expected = await load(full.outputs);
    if (!Bun.deepEquals(app, expected)) lost.push({ yaml, app, expected });
    else
      for (const change of changes) {
        const [now, wanted] = [withOption(outputs, id, change), withOption(full.outputs, id, change)];
        if (now === undefined || wanted === undefined) continue;
        const [changed, expectedChange] = await Promise.all([load(now), load(wanted)]);
        if (!Bun.deepEquals(changed, expectedChange))
          lost.push({ yaml, change, app: changed, expected: expectedChange });
      }
  }
  return lost;
};

test.each(recipes.map(({ id }) => id))(
  "the option checks reach every variant of the %s recipe",
  async (id) => {
    const converted = await convert({
      ".lando.yml": `name: app\nrecipe: ${id === "drupal" ? "drupal11" : id}\n`,
    });
    const variants = converted?.outputs.flatMap(({ fragment }) => mapping(fragment).variants ?? []);
    // An entry with no condition always applies.
    const conditions = variants?.flatMap((entry) => mapping(entry).when ?? []).map(String);
    const reached = (condition: string) =>
      (CHANGES[id] ?? []).some(([option]) => condition.includes(`recipe.${option}`));
    expect(conditions?.filter((condition) => !reached(condition))).toEqual([]);
  },
);
test.each(apps)(
  "no setting above the $label file is lost when it converts later",
  async (app) => {
    expect(await lostSettings(app)).toEqual([]);
  },
  60_000,
);

/** Services that differ in what Lando 3 ran when a file named nothing, and settings that change it. */
const TYPES = [
  "php:8.3",
  "node:24",
  "python:3.12",
  "apache",
  "mysql:8.0",
  "mariadb:11.4",
  "postgres:16",
  "mongo:7.0",
  "redis:7",
  "solr:9",
  "elasticsearch:8",
  "mailpit",
  "phpmyadmin",
] as const;
const SETTINGS = [
  "",
  "creds: {user: bob}",
  "port: 2525",
  "via: nginx",
  "via: cli",
  "portforward: true",
  "portforward: 3307",
  "build: [make]",
  "overrides: {image: 'my/image:1'}",
  "overrides: {build: ./docker}",
  "overrides: {command: serve}",
  "overrides: {ports: ['33060:33060']}",
  "overrides: {environment: {MYSQL_USER: bob, MYSQL_PASSWORD: secret}}",
  "overrides: {environment: {PATH: /mine, MAIL_HOST: mine}}",
  "config: {php: my.ini}",
] as const;
/** Each has a service of its own to change, and most have others that depend on it. */
const WORLDS = [
  ["the appserver of lamp", { name: "appserver", top: "recipe: lamp\n", type: "", others: "" }],
  [
    "the database of lamp",
    { name: "database", top: "recipe: lamp\n", type: "", others: "pma: {type: phpmyadmin}" },
  ],
  ["the database of drupal11", { name: "database", top: "recipe: drupal11\n", type: "", others: "" }],
  ["the appserver of mean", { name: "appserver", top: "recipe: mean\n", type: "", others: "" }],
  ["the database of mean", { name: "database", top: "recipe: mean\n", type: "", others: "" }],
  ...TYPES.map(
    (type) =>
      [
        `a ${type} service`,
        {
          name: "one",
          top: "proxy: {one: [one.lndo.site]}\ntooling: {t: {service: one, cmd: ls}}\n",
          type,
          others: 'database: {type: "mysql:8.0"}, mail: {type: mailpit, mailFrom: [one]}',
        },
      ] as const,
  ),
] as const;

const reports = (
  diagnostics: readonly ConfigTranslateDiagnostic[],
  service: string,
  kinds: readonly ConfigTranslateDiagnostic["kind"][],
) =>
  diagnostics.flatMap(({ kind, keyPath, message, remediation }) =>
    kinds.includes(kind) && keyPath[0] === "services" && keyPath[1] === service
      ? [`${message} ${remediation}`]
      : [],
  );

/** The order of ports means nothing, nor does the version of a type beside an image of the app's own. */
const alike = (services: Readonly<Record<string, unknown>>) =>
  Object.fromEntries(
    Object.entries(services).map(([name, value]) => {
      const service = mapping(value);
      const isOwn = service.image !== undefined || mapping(service.build).context !== undefined;
      return [
        name,
        {
          ...service,
          ...(isOwn ? { type: String(service.type).split(":")[0] } : {}),
          ...(Array.isArray(service.ports)
            ? { ports: service.ports.map((port) => JSON.stringify(port)).sort() }
            : {}),
        },
      ];
    }),
  );

/** Every setting two versions of a service disagree on, as `creds.user`. */
const differences = (left: unknown, right: unknown, path = ""): readonly (readonly string[])[] =>
  isPlainRecord(left) && isPlainRecord(right)
    ? [...new Set([...Object.keys(left), ...Object.keys(right)])].flatMap((key) =>
        differences(left[key], right[key], path === "" ? key : `${path}.${key}`),
      )
    : Bun.deepEquals(left, right)
      ? []
      : [[path, `${JSON.stringify(left)} instead of ${JSON.stringify(right)}`]];

/** The whole product takes many minutes. A stride that shares no factor with a list's length reaches all of it. */
const STRIDE = 97;
const CASES = SETTINGS.flatMap((below) =>
  ["", ...TYPES].flatMap((type) => SETTINGS.map((setting) => ({ below, type, setting }))),
).filter(({ type, setting }, index) => index % STRIDE === 0 && `${type}${setting}` !== "");

const flow = (...parts: readonly string[]) => parts.filter((part) => part !== "").join(", ");

test.each(WORLDS)(
  "%s has the defaults of what it becomes, in however many steps the files convert",
  async (_label, { name, top, type: first, others }) => {
    const failed: unknown[] = [];
    let compared = 0;
    for (const { below, type, setting } of CASES) {
      const own = flow(first === "" ? "" : `type: "${first}"`, below);
      const text = `name: app\n${top}services: {${flow(own === "" ? "" : `${name}: {${own}}`, others)}}\n`;
      const change = flow(type === "" ? "" : `type: "${type}"`, setting);
      const files = { ".lando.yml": text, [LOCAL]: `services: {${name}: {${change}}}\n` };
      const [established, full] = [await convert({ ".lando.yml": text }), await convert(files)];
      if (established === undefined || full === undefined) continue;
      // What the type below ignored is gone from the converted file, and its own note said so.
      if (reports(established.diagnostics, name, ["dropped"]).length > 0) continue;
      const partial = await convert({ [LOCAL]: files[LOCAL] }, established.outputs);
      if (partial === undefined) {
        failed.push({ first, below, change, refused: true });
        continue;
      }
      compared += 1;
      const [layered, whole] = [
        mapping(mapping(await load([...established.outputs, ...partial.outputs])).services),
        mapping(mapping(await load(full.outputs)).services),
      ];
      const notes = reports(partial.diagnostics, name, ["needs-review", "dropped"]);
      const lost = differences(alike(layered), alike(whole)).filter(([path = ""]) => {
        const [service, setting] = path.split(".");
        const named = [`services.${service}`, `services.${service}.${setting}`];
        return !notes.some((note) =>
          note.split(/[\s,]/u).some((word) => named.includes(word.replace(/\.$/u, ""))),
        );
      });
      if (lost.length > 0) failed.push({ first, below, change, lost: lost.map((l) => l.join(": ")), notes });
    }
    expect(failed).toEqual([]);
    expect(compared).toBeGreaterThan(CASES.length / 3);
  },
  60_000,
);

/** What a file sets for the web server, the PHP service's routes, and the nginx service's. */
const webFile = (via: string | undefined, routes: Readonly<Record<string, string | undefined>> = {}) =>
  JSON.stringify({
    ...(via === undefined ? {} : { config: { via } }),
    proxy: Object.fromEntries(
      Object.entries(routes).flatMap(([name, host]) => (host === undefined ? [] : [[name, [host]]])),
    ),
  });
const VIAS = [undefined, "apache", "nginx"] as const;
const HOSTS = [undefined, "app.lndo.site", "own.lndo.site"] as const;
const webApps = [".lando.base.yml", ".lando.yml"].flatMap((naming) =>
  VIAS.flatMap((via) =>
    VIAS.flatMap((localVia) =>
      HOSTS.flatMap((php) =>
        HOSTS.flatMap((nginx) =>
          [".lando.yml", LOCAL].map((routing) => ({ naming, via, localVia, php, nginx, routing })),
        ),
      ),
    ),
  ),
);

test.each(["lamp", "lemp", "symfony", "drupal11"])(
  "a converted %s app passes lint wherever its files switch web server and route to it",
  async (recipe) => {
    const harness = await makeCorpusHarness();
    let converted = 0;
    const failed: unknown[] = [];
    try {
      for (const app of webApps) {
        const { naming, via, localVia, php, nginx, routing } = app;
        const routes = { appserver: php, appserver_nginx: nginx };
        const files: Files = {
          [naming]: `name: app\nrecipe: ${recipe}\n`,
          ".lando.upstream.yml": webFile(via),
          ...(routing === LOCAL ? {} : { ".lando.dist.yml": webFile(undefined, routes) }),
          [LOCAL]: webFile(localVia, routing === LOCAL ? routes : {}),
        };
        const result = await harness.runFiles(
          Object.entries(files).map(([name, text]) => ({
            sourceId: name,
            name,
            bytes: new TextEncoder().encode(text),
          })),
        );
        if (result.stage === "valid") converted += 1;
        else if (result.stage !== "unsupported") failed.push({ ...app, result });
      }
    } finally {
      await harness.dispose();
    }
    expect(failed).toEqual([]);
    expect(converted).toBeGreaterThan(webApps.length / 2);
  },
  120_000,
);
