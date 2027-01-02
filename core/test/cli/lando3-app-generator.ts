/**
 * Lando 3 apps made at random, for lando3-generated-apps.test.ts. The same number always makes the same app.
 *
 * Every setting is one Lando 3 read somewhere, in any combination, so many of these apps never worked well in
 * Lando 3 either. Conversion still has to give each of them something Lando 4 can run, or say why it can't.
 */
import { isPlainRecord } from "@lando/sdk/landofile";

export type Files = Readonly<Record<string, string>>;
type Mapping = Readonly<Record<string, unknown>>;
const mapping = (value: unknown): Mapping => (isPlainRecord(value) ? value : {});

/** What picks each part of one app. */
const randomOf = (seed: number) => {
  let state = Math.imul(seed + 1, 0x9e3779b1) >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
  const chance = (likelihood: number): boolean => next() < likelihood;
  const pick = <A>(items: readonly [A, ...A[]]): A => items[Math.floor(next() * items.length)] ?? items[0];
  return { chance, pick };
};
type Random = ReturnType<typeof randomOf>;

export const RECIPES = [
  "lamp",
  "lemp",
  "laravel",
  "symfony",
  "joomla",
  "backdrop",
  "wordpress",
  "drupal7",
  "drupal8",
  "drupal9",
  "drupal10",
  "drupal11",
  "mean",
] as const;

/** The usual picks for each service type, starting with the unversioned spelling. */
const TYPES = {
  php: ["php", "php:8.1", "php:8.3", "php:8.4"],
  node: ["node", "node:22", "node:24"],
  python: ["python", "python:3.12", "python:3.14"],
  ruby: ["ruby", "ruby:3.3", "ruby:4.0"],
  go: ["go", "go:1.26"],
  dotnet: ["dotnet", "dotnet:8.0"],
  tomcat: ["tomcat", "tomcat:10"],
  apache: ["apache"],
  nginx: ["nginx"],
  varnish: ["varnish", "varnish:6.0"],
  mysql: ["mysql", "mysql:8.0", "mysql:8.4", "mysql:8.0.35"],
  mariadb: ["mariadb", "mariadb:10.11", "mariadb:11.4"],
  postgres: ["postgres", "postgres:16", "postgres:17"],
  mongo: ["mongo", "mongo:7.0"],
  mssql: ["mssql"],
  redis: ["redis", "redis:7", "redis:8"],
  memcached: ["memcached"],
  solr: ["solr", "solr:9"],
  elasticsearch: ["elasticsearch", "elasticsearch:8"],
  mailpit: ["mailpit"],
  mailhog: ["mailhog"],
  phpmyadmin: ["phpmyadmin", "phpmyadmin:5"],
} as const;
type Typed = keyof typeof TYPES;
/** `type: compose` runs an image of the app's own. */
type Kind = Typed | "compose";
const KINDS = Object.keys(TYPES) as [Typed, ...Typed[]];
const DATABASES = ["mysql", "mariadb", "postgres", "mongo"] as const;

/** Extra Lando 3 picks, kept out of the small overlays meant to work in both versions. */
const LEGACY_TYPES: Readonly<Partial<Record<Typed, readonly string[]>>> = {
  php: ["php:7.4", "php:custom"],
  node: ["node:18"],
  mysql: ["mysql:5.7"],
  mariadb: ["mariadb:10.6"],
  postgres: ["postgres:13"],
};

/** Text a shell reads and Lando 4's own syntax could be mistaken for. */
const SHELL = [
  "ls -la",
  "echo ${GREETING:-hello}",
  "echo $HOME && pwd",
  "echo '{{ name }}' | cat",
  'sh -c "echo $(date)"',
  "echo $$ > /tmp/pid",
] as const;

const WEB_SETTINGS = [
  "via",
  "webroot",
  "xdebug",
  "composer_version",
  "composer",
  "config",
  "command",
  "port",
  "ssl",
  "globals",
  "build",
  "build_as_root",
  "run",
  "overrides",
  "app_mount",
] as const;
const DATA_SETTINGS = [
  "creds",
  "portforward",
  "config",
  "port",
  "overrides",
  "healthcheck",
  "persist",
] as const;
const SETTINGS_OF: Readonly<Partial<Record<Kind, readonly string[]>>> = {
  mailpit: ["mailFrom", "port", "portforward"],
  mailhog: ["hogfrom", "port", "portforward"],
  phpmyadmin: ["hosts", "config"],
  solr: ["core", "config", "portforward"],
  varnish: ["backends", "ssl"],
  compose: ["overrides", "healthcheck", "build"],
};
const isWeb = (kind: Kind): boolean =>
  ["php", "node", "python", "ruby", "go", "dotnet", "tomcat", "apache", "nginx"].includes(kind);

const IMAGES: Readonly<Partial<Record<Kind, string>>> = {
  php: "php:8.3-apache",
  node: "node:22-alpine",
  mysql: "mysql:8.0.35",
  mariadb: "mariadb:10.6.12",
  postgres: "postgres:16.1",
  mongo: "mongo:6.0.5",
  redis: "redis:7.2",
};

/** The Compose settings an app put over what Lando 3 made of the service. */
const overridesOf = ({ pick }: Random, kind: Kind): Mapping =>
  pick<Mapping>([
    { image: `my/${kind}:1` },
    { image: IMAGES[kind] ?? `my/${kind}:2` },
    { build: "./docker" },
    { ports: ["8080:80"] },
    { ports: ["3306"] },
    { ports: ["33060:33060"] },
    { environment: { A: "b", GREETING: "${GREETING:-hello}" } },
    { environment: { PORT: "3000" } },
    { environment: { MAIL_HOST: "mine" } },
    { environment: { MYSQL_USER: "bob" } },
    { environment: { MYSQL_USER: "bob", MYSQL_PASSWORD: "secret", MYSQL_DATABASE: "shop" } },
    { environment: { MARIADB_ROOT_PASSWORD: "secret" } },
    { environment: { POSTGRES_PASSWORD: "secret" } },
    { environment: ["PATH=/mine", "B=c"] },
    { command: "serve --all" },
    { volumes: ["./php.ini:/usr/local/etc/php/conf.d/zz.ini"] },
    { volumes: ["data:/data"] },
    { extra_hosts: ["other:127.0.0.1"] },
  ]);

/** What the app's web server waits for. Only that one waits, so no two wait for each other. */
const dependenciesOf = (random: Random, names: readonly string[]): Mapping => {
  const { chance } = random;
  const [first, ...rest] = names.filter((name) => !["one", "appserver", "appserver_nginx"].includes(name));
  if (first === undefined || names.includes("one") || names.includes("appserver") || !chance(0.4)) return {};
  return dependsOn(random, [first, ...rest]);
};
const dependsOn = ({ pick }: Random, names: readonly [string, ...string[]]): Mapping => {
  const name = pick(names);
  return { depends_on: pick<unknown>([[name], { [name]: { condition: "service_started" } }]) };
};

const settingOf = (random: Random, kind: Kind, key: string, names: readonly string[]): unknown => {
  const { chance, pick } = random;
  const [first, ...rest] = names;
  if (first === undefined) return undefined;
  const name = () => pick([first, ...rest]);
  switch (key) {
    case "via":
      return pick(["apache", "nginx", "cli"]);
    case "webroot":
      return pick(["web", ".", "/web"]);
    case "xdebug":
      return pick<unknown>([true, false, "debug,develop"]);
    case "composer_version":
      return pick<unknown>(["2.7.7", "2-latest", false]);
    case "composer":
      return { "phpunit/phpunit": "*" };
    case "config":
      return pick<Mapping>([
        { php: "php.ini" },
        { database: "my.cnf" },
        { vhosts: "site.conf" },
        { server: "server.conf" },
      ]);
    case "command":
      return pick(["npm start", "serve --port 3000", "sh -c 'echo ${A:-b} && sleep 1'"]);
    case "port":
      return pick([3000, 80, 2525]);
    case "ssl":
      return true;
    case "globals":
      return { gulp: "latest" };
    case "build":
    case "build_as_root":
    case "run":
      return [pick(SHELL), ...(chance(0.3) ? ["make install"] : [])];
    case "overrides":
      return {
        ...overridesOf(random, kind),
        ...(chance(0.3) ? overridesOf(random, kind) : {}),
        ...dependenciesOf(random, names),
      };
    case "app_mount":
      return false;
    case "creds":
      return pick<Mapping>([
        { user: "bob" },
        { password: "secret" },
        { database: "shop" },
        { user: "bob", password: "secret", database: "shop" },
      ]);
    case "portforward":
      return pick<unknown>([true, 3307, false]);
    case "healthcheck":
      return pick<unknown>(["true", false]);
    case "persist":
      return true;
    case "mailFrom":
    case "hogfrom":
      return chance(0.4) ? [name(), name()] : [name()];
    case "hosts":
      return pick([["database"], ["db.example.com"], ["database", "db.example.com"]]);
    case "core":
      return "products";
    case "backends":
      return [name()];
    default:
      throw new Error(`No value for ${key}.`);
  }
};

/** One to three settings, mostly ones the type reads. */
const settingsOf = (random: Random, kind: Kind, names: readonly string[], least: 0 | 1): Mapping => {
  const { chance, pick } = random;
  const settings: Record<string, unknown> = {};
  const count = pick([least, 1, 1, 2, 3]);
  for (let index = 0; index < count; index += 1) {
    const fitting = SETTINGS_OF[kind] ?? (isWeb(kind) ? WEB_SETTINGS : DATA_SETTINGS);
    const [first = "overrides", ...rest] =
      kind !== "compose" && chance(0.1) ? [...WEB_SETTINGS, ...DATA_SETTINGS] : fitting;
    const key = pick([first, ...rest]);
    const value = settingOf(random, kind, key, names);
    if (value !== undefined) settings[key] = value;
  }
  return settings;
};

const kindFor = ({ chance, pick }: Random, name: string): Typed => {
  if (name === "appserver") return chance(0.6) ? "php" : "node";
  if (name === "database") return pick(DATABASES);
  if (name === "mail") return "mailpit";
  if (name === "hog") return "mailhog";
  if (name === "pma") return "phpmyadmin";
  if (name === "appserver_nginx") return "nginx";
  return chance(0.5) ? pick(["php", "node", "mysql", "apache"]) : pick(KINDS);
};

const composeService: Mapping = {
  type: "compose",
  services: { image: "traefik/whoami", command: "/whoami", environment: { A: "b" } },
};

const newService = (random: Random, name: string, names: readonly string[]): readonly [Kind, Mapping] => {
  const kind = kindFor(random, name);
  if (random.chance(0.04)) return ["compose", composeService];
  const type = random.pick([...TYPES[kind], ...(LEGACY_TYPES[kind] ?? [])]);
  const settings = settingsOf(random, kind, names, 0);
  const service: Mapping = {
    type,
    ...settings,
    ...(type === "php:custom"
      ? { overrides: { ...mapping(settings.overrides), image: "my/php:custom" } }
      : {}),
  };
  // Varnish waits for its backend, and for these, which wait for nothing.
  const [first, ...rest] = names.filter((other) => ["mail", "hog", "database"].includes(other));
  return kind === "varnish" && first !== undefined && random.chance(0.6)
    ? [
        kind,
        { ...service, overrides: { ...mapping(service.overrides), ...dependsOn(random, [first, ...rest]) } },
      ]
    : [kind, service];
};

const configOf = ({ chance, pick }: Random, recipe: string): Mapping => {
  const isMean = recipe === "mean";
  const entries: readonly [readonly [string, unknown], ...(readonly [string, unknown])[]] = isMean
    ? [
        ["node", pick(["22", "24", "18"])],
        ["database", pick(["mongo:7.0", "mongo:4.2", "postgres:16", "mysql"])],
        ["command", "npm run dev"],
        ["port", pick([80, 3000])],
        ["build", ["npm ci"]],
      ]
    : [
        ["via", pick(["apache", "nginx", "cli"])],
        ["via", pick(["apache", "nginx", "cli"])],
        ["php", pick(["8.2", "8.3", "7.4"])],
        ["webroot", pick(["web", "."])],
        [
          "database",
          pick([
            "mysql",
            "mysql:8.0",
            "mysql:5.7",
            "mariadb",
            "mariadb:11.4",
            "postgres",
            "postgres:16",
            "mongodb",
          ]),
        ],
        ["composer_version", pick<unknown>(["2.7.7", false])],
        ["xdebug", pick([true, false])],
        ["build", ["composer install"]],
        ["config", { php: "other.ini" }],
        ...(recipe === "laravel" || recipe === "symfony"
          ? ([
              ["cache", pick(["redis", "memcached", "redis:7"])],
              ["cache", "redis"],
            ] as const)
          : []),
      ];
  return Object.fromEntries([pick(entries), ...(chance(0.5) ? [pick(entries)] : [])]);
};

/** The hostnames an app gives a service, with and without the port they reach. The first is a recipe's own. */
const routesOf = ({ chance, pick }: Random, service: string): readonly unknown[] => [
  `${service === "appserver" || service === "one" ? pick(["app", service]) : service}.lndo.site${pick(["", "", ":3000", ":80", "/path"])}`,
  ...(chance(0.15) ? [`*.${service}.lndo.site`] : []),
  ...(chance(0.1)
    ? [
        `shop.${service}.lndo.site${pick([":4000", ""])}`,
        `shop.${service}.lndo.site${pick([":3000", "", "/path"])}`,
      ]
    : []),
];

const stepsOf = ({ chance, pick }: Random, names: readonly string[]): readonly unknown[] => {
  const [first = "appserver", ...rest] = names;
  return [
    { [pick([first, ...rest])]: pick(SHELL) },
    ...(chance(0.3) ? [{ [pick([first, ...rest])]: pick(SHELL) }] : []),
  ];
};

/** One file of an app. A later one changes what the ones below it set. */
const fileOf = (
  random: Random,
  app: { readonly recipe: string | undefined; readonly names: Map<string, Kind>; readonly isFirst: boolean },
): Mapping => {
  const { chance, pick } = random;
  const { recipe, names, isFirst } = app;
  const known = () => [...names.keys()];
  const services: Record<string, unknown> = {};
  const add = (name: string) => {
    const others = known().filter((other) => other !== name);
    const [kind, service] = newService(random, name, others);
    names.set(name, kind);
    services[name] = service;
  };
  const change = (name: string) => {
    const before = names.get(name) ?? "php";
    if (chance(isFirst ? 0.02 : 0.12)) {
      services[name] = pick<unknown>([null, false]);
      return;
    }
    if (chance(isFirst ? 0.2 : 0.3)) {
      add(name);
      return;
    }
    if (!isFirst && chance(0.15)) {
      // A small file that is valid in both versions.
      const kind = kindFor(random, name);
      names.set(name, kind);
      services[name] = {
        type: pick(TYPES[kind]),
        ...(chance(0.4) ? { command: "npm start" } : {}),
        ...(chance(0.2) ? { port: 3000 } : {}),
      };
      return;
    }
    services[name] = settingsOf(
      random,
      before,
      known().filter((other) => other !== name),
      1,
    );
  };
  /** A PHP server of the app's own, which Lando 3 also ran with `via: cli`. */
  const isOwnServer = recipe !== undefined && recipe !== "mean" && chance(0.05);
  if (isFirst && recipe === undefined) {
    for (const name of ["one", ...(chance(0.6) ? ["two"] : []), ...(chance(0.4) ? ["database"] : [])])
      add(name);
  } else {
    const [first = "one", ...rest] = known();
    if (chance(isFirst ? 0.6 : 0.8)) change(pick([first, ...rest]));
    if (chance(0.2)) change(pick([first, ...rest]));
    if (chance(0.15)) add("three");
  }
  for (const name of ["mail", "hog", "pma"]) if (!names.has(name) && chance(0.12)) add(name);
  if (isOwnServer)
    services.appserver = {
      ...mapping(services.appserver),
      overrides: { command: "php -S 0.0.0.0:80 -t /app" },
    };
  const [first = "one", ...rest] = known();
  const name = () => pick([first, ...rest]);
  const routed = name();
  const often = isFirst ? 0.3 : 0.2;
  return {
    ...(recipe !== undefined && (isOwnServer || chance(isFirst ? 0.6 : 0.25))
      ? { config: { ...configOf(random, recipe), ...(isOwnServer ? { via: "cli" } : {}) } }
      : {}),
    ...(Object.keys(services).length === 0 ? {} : { services }),
    ...(chance(often) ? { proxy: { [routed]: routesOf(random, routed) } } : {}),
    // Empty, which takes the routes of the files below away.
    ...(!isFirst && chance(0.05) ? { proxy: pick<unknown>([null, { [routed]: null }]) } : {}),
    ...(chance(often)
      ? {
          tooling: {
            [pick(["t", "greet"])]: pick<unknown>([
              { service: name(), cmd: pick(SHELL) },
              { service: name(), cmd: [pick(SHELL), pick(SHELL)] },
              { service: ":s", cmd: pick(SHELL), options: { s: { default: name(), describe: "Where" } } },
            ]),
          },
        }
      : {}),
    ...(chance(often / 2) ? { events: { [pick(["post-start", "pre-t"])]: stepsOf(random, known()) } } : {}),
  };
};

/** Recipes that Lando 4 has one recipe for, so an app can go from one to another. */
const LIKE_LAMP = ["drupal7", "drupal9", "drupal10", "lamp"] as const;

/**
 * The app with what a Drupal site often sets itself: its login, its Drush, and the recipe again in a later
 * file. It picks from numbers of its own, so the other apps stay the same.
 */
const withDrupalSettings = (
  seed: number,
  recipe: string | undefined,
  files: Readonly<Record<string, Mapping>>,
): Readonly<Record<string, Mapping>> => {
  if (recipe === undefined || (recipe !== "lamp" && !recipe.startsWith("drupal"))) return files;
  const { chance, pick } = randomOf(seed + 0x10000);
  const naming = Object.values(files).findIndex((file) => file.recipe !== undefined);
  return Object.fromEntries(
    Object.entries(files).map(([name, file], index) => {
      const { config, services, tooling } = mapping(file);
      const database = mapping(services).database;
      const ownsLogin = index === 0 && chance(0.5) && (database === undefined || isPlainRecord(database));
      const drush = pick<unknown>([false, { service: "appserver", cmd: "drush --root=/app/web" }]);
      const added = {
        ...(chance(0.3) ? { drush_uri: "https://app.lndo.site" } : {}),
        ...(chance(0.2) ? { drush: pick<unknown>([8, "^8", "8.4.12", false]) } : {}),
      };
      const again =
        index > naming && chance(0.4)
          ? recipe !== "drupal8" && recipe !== "drupal11" && chance(0.3)
            ? pick(LIKE_LAMP)
            : recipe
          : undefined;
      return [
        name,
        {
          ...file,
          ...(again === undefined ? {} : { recipe: again }),
          ...(Object.keys(added).length === 0 ? {} : { config: { ...mapping(config), ...added } }),
          ...(ownsLogin
            ? {
                services: {
                  ...mapping(services),
                  database: {
                    ...mapping(database),
                    creds: { user: "bob", password: "secret", database: "shop" },
                  },
                },
              }
            : {}),
          ...(index === 0 && chance(0.4) ? { tooling: { ...mapping(tooling), drush } } : {}),
        },
      ];
    }),
  );
};

const RECIPE_SERVICES: ReadonlySet<string> = new Set(["appserver", "appserver_nginx", "database"]);

/** Varnish waits for its backend, so a service that waits for Varnish could wait for itself. */
const withoutWaitingForVarnish = (
  files: Readonly<Record<string, Mapping>>,
): Readonly<Record<string, Mapping>> => {
  const varnish = new Set(
    Object.values(files).flatMap(({ services }) =>
      Object.entries(mapping(services)).flatMap(([name, service]) =>
        String(mapping(service).type).startsWith("varnish") ? [name] : [],
      ),
    ),
  );
  if (varnish.size === 0) return files;
  const waitsForOne = (dependencies: unknown) =>
    (Array.isArray(dependencies) ? dependencies : Object.keys(mapping(dependencies))).some((name) =>
      varnish.has(name),
    );
  return Object.fromEntries(
    Object.entries(files).map(([file, app]) => [
      file,
      app.services === undefined
        ? app
        : {
            ...app,
            services: Object.fromEntries(
              Object.entries(mapping(app.services)).map(([name, service]) => {
                const { depends_on: dependencies, ...overrides } = mapping(mapping(service).overrides);
                return [name, waitsForOne(dependencies) ? { ...mapping(service), overrides } : service];
              }),
            ),
          },
    ]),
  );
};

/** Settings of two files that rarely meet by chance: the lowest one, and what the highest one changes about it. */
const withRareChange = (
  files: Readonly<Record<string, Mapping>>,
  recipe: string | undefined,
): Readonly<Record<string, Mapping>> => {
  const entries = Object.entries(files);
  const [first, last] = [entries[0], entries.at(-1)];
  if (first === undefined || last === undefined || first === last || recipe === "mean") return files;
  const [below, above]: readonly [Mapping, Mapping] =
    recipe === undefined
      ? [
          {
            api: { type: "node:22" },
            api2: { type: "node:22" },
            extra: { type: "node:22" },
            cache: { type: "varnish", backends: ["api"], overrides: { depends_on: ["extra"] } },
          },
          { extra: false, cache: { backends: ["api2"] } },
        ]
      : [
          { appserver: { config: { php: "php.ini" }, overrides: { depends_on: ["database"] } } },
          {
            appserver: {
              build: ["make install"],
              overrides: { depends_on: { database: { condition: "service_started" } } },
            },
          },
        ];
  const withServices = (file: Mapping, added: Mapping): Mapping => ({
    ...file,
    services: {
      ...mapping(file.services),
      ...Object.fromEntries(
        Object.entries(added).map(([name, service]) => [
          name,
          isPlainRecord(service) ? { ...mapping(mapping(file.services)[name]), ...service } : service,
        ]),
      ),
    },
  });
  const changed = withServices(last[1], above);
  return {
    ...files,
    [first[0]]: withServices(first[1], below),
    [last[0]]:
      recipe === undefined
        ? changed
        : { ...changed, config: { ...mapping(changed.config), config: { php: "other.ini" } } },
  };
};

/** The files of one app, lowest first. */
export const generateApp = (seed: number): Readonly<Record<string, Mapping>> => {
  const random = randomOf(seed);
  const { chance, pick } = random;
  const recipe = chance(0.55) ? pick(RECIPES) : undefined;
  const names = new Map<string, Kind>(
    recipe === undefined
      ? []
      : [
          ["appserver", recipe === "mean" ? "node" : "php"],
          ["database", recipe === "mean" ? "mongo" : "mysql"],
          ...(recipe === "lemp" ? ([["appserver_nginx", "nginx"]] as const) : []),
        ],
  );
  const files = pick([
    [".lando.yml"],
    [".lando.yml", ".lando.local.yml"],
    [".lando.yml", ".lando.local.yml"],
    [".lando.base.yml", ".lando.yml"],
    [".lando.yml", ".lando.local.yml", ".lando.user.yml"],
    [".lando.dist.yml", ".lando.yml", ".lando.local.yml"],
  ]);
  const naming = pick([files[0], ".lando.yml"]);
  const typed = new Map<string, unknown>(
    recipe === undefined ? [] : [...names].map(([name]) => [name, recipe]),
  );
  const made = withoutWaitingForVarnish(
    Object.fromEntries(
      files.map((file, index) => {
        const own = fileOf(random, { recipe, names, isFirst: index === 0 });
        const services = Object.entries(mapping(own.services)).map(([name, service]) => {
          // A service that comes back after a file removed it needs a type again.
          const settings =
            isPlainRecord(service) && service.type === undefined && !typed.has(name)
              ? {
                  ...(names.get(name) === "compose" ? composeService : { type: names.get(name) }),
                  ...service,
                }
              : service;
          if (!isPlainRecord(settings) && (recipe === undefined || !RECIPE_SERVICES.has(name)))
            typed.delete(name);
          else typed.set(name, settings);
          return [name, settings];
        });
        return [
          file,
          {
            ...(file === ".lando.yml" ? { name: "app" } : {}),
            ...(recipe !== undefined && file === naming ? { recipe } : {}),
            ...own,
            ...(services.length === 0 ? {} : { services: Object.fromEntries(services) }),
          },
        ];
      }),
    ),
  );
  // Last, so that one more of these leaves every other app as it was.
  return withDrupalSettings(seed, recipe, chance(0.06) ? withRareChange(made, recipe) : made);
};

/** A file with a setting of every kind a recipe app can have. */
const FILE_OF_EVERYTHING = `name: app
excludes: [node_modules]
env_file: [.env]
config:
  via: nginx
  php: "8.3"
  webroot: web
  xdebug: true
  composer_version: "2"
  database: "mariadb:11.4"
  build_root: ["cp /app/tool /usr/bin"]
  build: [composer install]
  composer: {phpunit/phpunit: "*"}
  config: {php: php.ini, database: my.cnf}
services:
  appserver:
    build_as_root: ["apt-get update", "tool --setup"]
    build: ["tool --user"]
    run: [echo hi]
    overrides: {environment: {A: b}, depends_on: [cache]}
  appserver_nginx: {overrides: {environment: {C: d}}}
  database: {portforward: 3307, creds: {user: bob}}
  cache: {type: "redis:7", persist: true, healthcheck: redis-cli ping}
proxy:
  appserver: [app.lndo.site, "www.app.lndo.site/path"]
  appserver_nginx: [two.lndo.site]
events:
  post-start: [{appserver: echo a}, {appserver_nginx: nginx -t}, {appserver: echo c}]
tooling:
  reload: {service: appserver_nginx, cmd: nginx -s reload}
  both: {service: appserver, cmd: [echo 1, echo 2], options: {fast: {describe: Fast, alias: [f]}}}
`;

/** The same settings where an app can have them around the file that names its recipe. */
export const appsOfEverything = (
  recipe: string,
): readonly (readonly [string, Readonly<Record<string, unknown>>])[] => {
  const all: unknown = Bun.YAML.parse(FILE_OF_EVERYTHING);
  const named = { recipe };
  // Drupal 8 converts only on a PHP version of its own.
  const php8 = recipe === "drupal8" ? { php: "8.1" } : undefined;
  return [
    ["in one file", { ".lando.yml": { ...named, ...mapping(all) } }],
    [
      "beside a recipe file",
      { ".lando.recipe.yml": named, ".lando.dist.yml": all, ".lando.yml": { name: "app" } },
    ],
    ["above the recipe", { ".lando.yml": { name: "app", ...named }, ".lando.local.yml": all }],
    ["below the recipe", { ".lando.base.yml": all, ".lando.yml": { name: "app", ...named } }],
    [
      "with an app task below the recipe",
      {
        ".lando.base.yml": { tooling: { composer: { service: "appserver", cmd: "custom-composer" } } },
        ".lando.yml": { name: "app", ...named, ...(php8 && { config: php8 }) },
      },
    ],
    [
      "with a tooling option selecting nginx before it is removed",
      {
        ".lando.yml": {
          name: "app",
          ...named,
          config: { ...php8, via: "nginx" },
          tooling: {
            inspect: { service: ":host", cmd: "nginx -t", options: { host: { default: "appserver_nginx" } } },
          },
        },
        ".lando.local.yml": { config: { via: "apache" } },
      },
    ],
  ];
};

/** Reduced cases keep exercising the same layers when the generator's random choices change. */
export const layeredApps = [
  [
    "a probe before a service user",
    {
      ".lando.yml": { name: "app", services: { web: { type: "php:8.3", healthcheck: "id -u" } } },
      ".lando.local.yml": { services: { web: { meUser: "www-data" } } },
    },
  ],
  [
    "a mail sender removed and restored as PHP",
    {
      ".lando.yml": {
        name: "app",
        services: { worker: { type: "node:22" }, mail: { type: "mailpit", mailFrom: ["worker"] } },
      },
      ".lando.local.yml": { services: { worker: null } },
      ".lando.user.yml": { services: { worker: { type: "php:8.3" } } },
    },
  ],
  [
    "an explicit database port before portforward",
    {
      ".lando.yml": {
        name: "app",
        recipe: "lamp",
        services: { database: { overrides: { ports: ["3306"] } } },
      },
      ".lando.local.yml": { services: { database: { portforward: 3307 } } },
    },
  ],
  [
    "a proxy before its MEAN service",
    {
      ".lando.base.yml": { proxy: { appserver: ["app.lndo.site:3000"] } },
      ".lando.yml": { name: "app", recipe: "mean" },
    },
  ],
  [
    "a server after Varnish is removed",
    {
      ".lando.base.yml": { services: { one: { type: "node" }, two: { type: "varnish", backends: ["one"] } } },
      ".lando.yml": { name: "app", services: { two: null } },
    },
  ],
  [
    "a Laravel image before nginx",
    {
      ".lando.yml": { name: "app", recipe: "laravel" },
      ".lando.local.yml": { services: { appserver: { overrides: { image: "my/php:1" } } } },
      ".lando.user.yml": { services: { appserver: { via: "nginx" } } },
    },
  ],
  [
    "an appserver image before WordPress",
    {
      ".lando.base.yml": { services: { appserver: { overrides: { image: "php:8.3-apache" } } } },
      ".lando.yml": { name: "app", recipe: "wordpress" },
    },
  ],
  [
    "WordPress returning to PHP",
    {
      ".lando.yml": { name: "app", recipe: "wordpress" },
      ".lando.local.yml": {
        services: { appserver: { type: "node:24" } },
        proxy: { appserver: ["app.lndo.site:3000"] },
      },
      ".lando.user.yml": { config: { via: "nginx" }, services: { appserver: { type: "php:8.3" } } },
    },
  ],
] as const;
