/**
 * What Lando 3 ran when a file left a setting out.
 *
 * An app relies on these without saying so, and Lando 4's defaults differ, so conversion writes them under
 * whatever the app sets itself. A service type's default version is in the catalog. What a recipe left out
 * joins the app's files before they convert (config-settings.ts); logins and PHP settings are added to the
 * converted services here.
 */
import { DATABASE_FAMILY_ENV_KEYS, type DatabaseFamily } from "@lando/sdk/database-creds";
import { reset } from "@lando/sdk/landofile";
import { DEFAULT_PASSWORD } from "@lando/sdk/secrets";
import { catalogTypeId } from "./catalog.ts";
import { equal } from "./layer-delta-values.ts";
import { LANDO3_PATH } from "./lower-builder-options.ts";
import { type V4Wire, asList, mapping } from "./lowering-contract.ts";

/** The services every Lando 3 recipe had, under their Lando 4 names. MEAN calls its app server `api`. */
export const LANDO3_RECIPE_SERVICES = ["appserver", "api", "database"] as const;

interface RecipeDefaults {
  readonly php?: string;
  readonly node?: string;
  readonly database: string;
  /** What a bare version name meant, where the recipe differs from the service type's own default. */
  readonly bare?: Readonly<Record<string, string>>;
  /** The commands of tasks the Lando 4 recipe does not have. */
  readonly tasks?: Readonly<Record<string, string>>;
}

const PHP_TASK = { php: "php" };

// Lando 3.26.9. npx runs the Yarn an image has, and fetches one for Node.js 26 and later, which have none.
export const LANDO3_RECIPES: Readonly<Record<string, RecipeDefaults>> = {
  lamp: { php: "7.4", database: "mysql" },
  lemp: { php: "8.3", database: "mysql" },
  laravel: { php: "8.3", database: "mysql", bare: { redis: "5" }, tasks: PHP_TASK },
  symfony: { php: "8.2", database: "mysql", bare: { redis: "5" }, tasks: PHP_TASK },
  wordpress: { php: "7.4", database: "mysql", tasks: PHP_TASK },
  backdrop: { php: "8.2", database: "mariadb:10.6" },
  joomla: { php: "7.4", database: "mysql" },
  drupal: {
    php: "8.3",
    database: "mysql",
    bare: { mysql: "8.0", mariadb: "10.6", postgres: "16" },
    tasks: PHP_TASK,
  },
  mean: { node: "18", database: "mongodb:7.0", tasks: { yarn: "npx --yes yarn" } },
};

/** The php.ini settings an app can notice where Lando 4 has another default. */
export const LANDO3_PHP_INI = {
  memory_limit: "1G",
  error_reporting: "E_ALL & ~E_DEPRECATED",
};

export interface Lando3Login {
  readonly creds: Readonly<Record<string, string>>;
  readonly environment: Readonly<Record<string, string>>;
}

const typeId = (type: unknown): string =>
  typeof type === "string" ? catalogTypeId(type.split(":")[0] ?? type) : "";
const isFamily = (id: string): id is DatabaseFamily => Object.hasOwn(DATABASE_FAMILY_ENV_KEYS, id);
const familyOf = (type: unknown): DatabaseFamily | undefined => {
  const id = typeId(type);
  return isFamily(id) ? id : undefined;
};

/** A database's default login. A recipe's own name replaced the type's defaults in the one it made. */
export const lando3Login = (family: DatabaseFamily, recipe?: string): Lando3Login | undefined => {
  switch (family) {
    case "mysql":
    case "mariadb":
      return {
        creds: { user: recipe ?? family, password: recipe ?? family, database: recipe ?? "database" },
        environment: {},
      };
    // Lando 3 ignored any other user, and took connections without a password.
    case "postgres":
      return {
        creds: { user: "postgres", database: recipe ?? "database" },
        environment: { POSTGRES_HOST_AUTH_METHOD: "trust" },
      };
    // SQL Server refuses a recipe's name as a password, so only the type's own ever worked.
    case "mssql":
      return { creds: { password: "he11oTHERE" }, environment: {} };
    case "mongodb":
      return undefined;
    default:
      return family satisfies never;
  }
};

/** What the image's own variables already set, which Lando 4 reads as creds. */
const nativeMembers = (family: DatabaseFamily, environment: V4Wire): ReadonlySet<string> => {
  const variables: Readonly<Record<string, readonly string[]>> = DATABASE_FAMILY_ENV_KEYS[family];
  const members = Object.entries(variables).flatMap(([member, names]) =>
    names.some((name) => environment[name] !== undefined) ? [member] : [],
  );
  return new Set(family === "mssql" && members.length > 0 ? [...members, "password"] : members);
};

const under = (own: unknown, added: V4Wire, removed: V4Wire = {}): V4Wire => ({
  ...Object.fromEntries(
    Object.keys(removed)
      .filter((key) => !Object.hasOwn(added, key))
      .map((key) => [key, reset()]),
  ),
  ...added,
  ...mapping(own),
});

/** The login that replaces the one an established file holds, when conversion wrote that for another type. */
const replacedLogin = (established: V4Wire, family: DatabaseFamily) => {
  const before = familyOf(established.type);
  if (before === undefined || before === family) return undefined;
  const { database } = mapping(established.creds);
  for (const recipe of [undefined, ...(typeof database === "string" ? [database] : [])]) {
    const removed = lando3Login(before, recipe);
    const login = lando3Login(family, recipe);
    if (login !== undefined && removed !== undefined && equal(removed.creds, established.creds))
      return { login, removed };
  }
  return undefined;
};

export interface DefaultsContext {
  /** The recipe the Lando 3 files name, as they spell it. */
  readonly recipe: string | undefined;
  /** A service of the converted app, with the files below it. */
  readonly effective: (name: string) => V4Wire;
  /** What the Lando 4 files below hold for a service they define. */
  readonly established: (name: string) => V4Wire | undefined;
  /** Whether a task or event of the Lando 3 files runs a command in the service. */
  readonly runsCommands: (name: string) => boolean;
  /** Whether the Lando 3 files say how to publish the service. */
  readonly setsPortforward: (name: string) => boolean;
  readonly listenerPort: (type: string) => number | undefined;
  readonly report: (kind: "generated" | "needs-review", message: string, remediation: string) => void;
}

/** Lando 3 published a recipe's own database, so database apps on the host could connect. */
const withPublishedPort = (
  name: string,
  patch: V4Wire,
  family: DatabaseFamily,
  { recipe, established, listenerPort, setsPortforward }: DefaultsContext,
): V4Wire => {
  const port = patch.port ?? listenerPort(family);
  return name !== "database" ||
    recipe === undefined ||
    established(name) !== undefined ||
    setsPortforward(name) ||
    port === undefined
    ? patch
    : { ...patch, ports: [String(port), ...asList(patch.ports)] };
};

const withDatabaseLogin = (
  name: string,
  patch: V4Wire,
  family: DatabaseFamily,
  { recipe, established, listenerPort, report }: DefaultsContext,
): V4Wire => {
  const below = established(name);
  if (below !== undefined) {
    const replaced = replacedLogin(below, family);
    if (replaced === undefined) return patch;
    const { login, removed } = replaced;
    const environment = under(patch.environment, login.environment, removed.environment);
    const published = [familyOf(below.type), family].map((id) => [String(id && listenerPort(id))]);
    return {
      ...(equal(below.ports, published[0]) ? { ports: published[1] } : {}),
      ...patch,
      creds: under(patch.creds, login.creds, removed.creds),
      ...(Object.keys(environment).length === 0 ? {} : { environment }),
    };
  }
  const login = lando3Login(family, name === "database" ? recipe : undefined);
  if (login === undefined) {
    report(
      "needs-review",
      `Lando 3 ran ${name} without a login. Lando 4 always gives MongoDB one.`,
      `Add the login to the app's MongoDB connection, with authSource=admin. lando info ${name} shows it, and services.${name}.creds changes it.`,
    );
    return patch;
  }
  const environment = mapping(patch.environment);
  const native = nativeMembers(family, environment);
  const creds = Object.fromEntries(
    Object.entries(login.creds).filter(
      ([member]) => !native.has(member) && !Object.hasOwn(mapping(patch.creds), member),
    ),
  );
  const isWritten = Object.keys(creds).length > 0;
  const kept = `Kept the login Lando 3 gave ${name} where this app sets none.`;
  const change = `To use another login, change services.${name}.creds.`;
  if ((family === "mysql" || family === "mariadb") && !native.has("rootPassword"))
    report(
      "needs-review",
      `${isWritten ? `${kept} ` : ""}Its root user had no password in Lando 3, and has the password ${DEFAULT_PASSWORD} in Lando 4.`,
      `If the app or a script signs in as root, give it that password.${isWritten ? ` ${change}` : ""}`,
    );
  else if (isWritten) report("generated", kept, change);
  const variables = native.has("password") ? environment : { ...login.environment, ...environment };
  return {
    ...patch,
    ...(isWritten ? { creds: under(patch.creds, creds) } : {}),
    ...(Object.keys(variables).length === 0 ? {} : { environment: variables }),
  };
};

/** Lando 3's phpMyAdmin signed in as root, so it showed every database whatever the app's own login was. */
const withAdminLogin = (patch: V4Wire, { effective, established }: DefaultsContext): V4Wire => {
  const hosts = patch.hosts === undefined ? ["database"] : [patch.hosts].flat();
  const names = hosts.filter((host): host is string => typeof host === "string");
  if (names.some((name) => established(name) !== undefined)) return patch;
  const passwords = names.map((name): unknown => {
    const service = effective(name);
    // Another host than the app's own still has whatever login Lando 3 used.
    if (familyOf(service.type) === undefined) return "";
    const { MYSQL_ROOT_PASSWORD, MARIADB_ROOT_PASSWORD } = mapping(service.environment);
    return MYSQL_ROOT_PASSWORD ?? MARIADB_ROOT_PASSWORD ?? DEFAULT_PASSWORD;
  });
  return { ...patch, creds: { user: "root", password: passwords[0] ?? DEFAULT_PASSWORD } };
};

const withEnvironment = (patch: V4Wire, defaults: Readonly<Record<string, string>>): V4Wire => ({
  ...patch,
  environment: { ...defaults, ...mapping(patch.environment) },
});

/** The services tasks and events run in. A task can ask for one of them when it runs, so it can be any. */
export const commandServices = ({
  tasks,
  events,
  taskService,
  fallback,
  all,
}: {
  readonly tasks: readonly V4Wire[];
  readonly events: V4Wire;
  /** The service of the task an event surrounds, where a step that names none runs. */
  readonly taskService: (task: string) => unknown;
  readonly fallback: string;
  readonly all: readonly string[];
}): readonly string[] => {
  const targets = [
    ...tasks.flatMap(({ cmd, cmds, service }) => [
      ...(cmd === undefined ? [] : [service]),
      ...asList(cmds).map((step) => mapping(step).service ?? service),
    ]),
    ...Object.entries(events).flatMap(([event, steps]) =>
      asList(steps).map((step) => mapping(step).service ?? taskService(event.replace(/^(?:pre|post)-/u, ""))),
    ),
  ].map((target) => String(target ?? fallback));
  return targets.some((target) => target !== ":host" && target.startsWith(":")) ? all : targets;
};

/** Commands the app's own packages install, such as phpunit or gulp, ran by name in Lando 3. */
const withPath = (
  name: string,
  type: string,
  patch: V4Wire,
  { established, runsCommands }: DefaultsContext,
): V4Wire => {
  const { app, artifact, prepare } = mapping(patch.build);
  const runs =
    runsCommands(name) ||
    patch.command !== undefined ||
    [app, artifact, prepare].some((steps) => asList(steps).length > 0);
  return !runs || mapping(established(name)?.environment).PATH !== undefined
    ? patch
    : withEnvironment(patch, {
        // Lando 4 has no /helpers.
        PATH: (LANDO3_PATH[type] ?? []).filter((directory) => directory !== "/helpers").join(":"),
      });
};

/** Where Lando 3 and Lando 4 mount an app's own PHP settings. */
const PHP_INI_DIR = "/usr/local/etc/php/";

const withPhpSettings = (
  name: string,
  patch: V4Wire,
  { effective, established, report }: DefaultsContext,
): V4Wire => {
  const { image, build } = effective(name);
  // Lando 4 refuses ini: for PHP it does not know, which reads the image's own files.
  if (image !== undefined || mapping(build).context !== undefined) return patch;
  const below = established(name);
  const limit = mapping(patch.environment).PHP_MEMORY_LIMIT;
  const ownFile = Array.isArray(patch.mounts)
    ? patch.mounts.some((mount) => String(mapping(mount).target).startsWith(PHP_INI_DIR))
    : false;
  if (!ownFile) {
    if (below !== undefined) return patch;
    const memory = typeof limit === "string" && !limit.includes("$") ? { memory_limit: limit } : {};
    return { ...patch, ini: { ...LANDO3_PHP_INI, ...memory } };
  }
  // Lando 4 reads ini: after every file, so what conversion wrote before has to go.
  const replaces = below?.ini !== undefined && equal(below.ini, LANDO3_PHP_INI);
  if (below !== undefined && !replaces) {
    if (below.ini !== undefined)
      report(
        "needs-review",
        `An earlier file sets PHP settings under services.${name}.ini, which win over this app's own PHP settings file.`,
        `Remove from services.${name}.ini what the file should decide.`,
      );
    return patch;
  }
  report(
    "needs-review",
    `Lando 3 put these under this app's own PHP settings file, and Lando 4 has other defaults: ${Object.entries(
      LANDO3_PHP_INI,
    )
      .map(([key, value]) => `${key} = ${value}`)
      .join(", ")}.`,
    "Add the ones the app needs to that file.",
  );
  return {
    // A copy of Lando 3's own file reads this.
    ...withEnvironment(patch, { PHP_MEMORY_LIMIT: LANDO3_PHP_INI.memory_limit }),
    ...(replaces ? { ini: reset() } : {}),
  };
};

const INSTALLS_PACKAGES =
  /\b(?:npm|yarn|pnpm|bun)\s+(?:install|ci|i)\b(?!.*\s(?:-g|--global)\b)|\b(?:yarn|pnpm)\s*(?:$|[";&|])/u;

/** The Node.js images that come without Yarn. Lando 3 installed it there. */
const WITHOUT_YARN = /^node:(?:lts|2[6-9]|[3-9]\d)/u;

/** What a Node.js service's own commands miss in Lando 4. */
const reviewNodeCommands = (
  name: string,
  { appMount, build, command, globals, type }: V4Wire,
  ctx: DefaultsContext,
): void => {
  const { app, prepare } = mapping(build);
  const commands = [prepare, app, command].flat().map((step) => JSON.stringify(step) ?? "");
  // The recipe's own command installs packages first.
  if (command !== undefined && appMount !== false && !commands.some((text) => INSTALLS_PACKAGES.test(text)))
    ctx.report(
      "needs-review",
      `Lando 4 keeps ${name}'s node_modules in its own volume, which starts empty, not in the project folder.`,
      `If the app has packages, install them before ${name} starts, for example with npm ci under services.${name}.build.prepare.`,
    );
  if (
    WITHOUT_YARN.test(String(type)) &&
    mapping(globals).yarn === undefined &&
    commands.some((text) => /\byarn\b/u.test(text))
  )
    ctx.report(
      "needs-review",
      `${name} runs yarn, which Node.js 26 and later images don't include.`,
      `Name the Yarn version as packageManager in package.json, or add yarn to services.${name}.globals.`,
    );
  if (commands.some((text) => text.includes("/var/www")))
    ctx.report(
      "needs-review",
      `Lando 3 kept ${name}'s files in /var/www across rebuilds. Lando 4 doesn't.`,
      `Use a folder under /app, or a volume mounted at /var/www in services.${name}.volumes.`,
    );
};

/** Lando 3's Apache read .htaccess files, which carry the rewrite rules of most PHP apps. */
const withHtaccess = (name: string, patch: V4Wire, { effective }: DefaultsContext): V4Wire => {
  const { allowOverride, build, command, entrypoint, image, via } = { ...effective(name), ...patch };
  // Lando 4 refuses the setting for a server it does not configure.
  const isOwn = [mapping(build).context, command, entrypoint, image].some((own) => own !== undefined);
  return isOwn || allowOverride !== undefined || (via !== undefined && via !== "apache")
    ? patch
    : { ...patch, allowOverride: true };
};

/** The services Lando 3's Mailpit told where to send mail, and the variables it told them with. */
export const mailpitSenders = (name: string, { mailFrom, port, type }: V4Wire) =>
  typeId(type) === "mailpit" && mailFrom !== false
    ? {
        senders: asList(mailFrom ?? ["appserver"]).map(String),
        environment: { MAIL_HOST: name, MAIL_PORT: String(port ?? 1025) },
      }
    : undefined;

/** A service's settings with what Lando 3 ran, under what the app sets. */
export const withLando3Defaults = (name: string, patch: V4Wire, ctx: DefaultsContext): V4Wire => {
  const type = patch.type ?? ctx.effective(name).type;
  const family = familyOf(type);
  if (family !== undefined)
    return withDatabaseLogin(name, withPublishedPort(name, patch, family, ctx), family, ctx);
  const id = typeId(type);
  const isNew = ctx.established(name) === undefined;
  if (id === "php") {
    const reached = withPath(name, id, patch, ctx);
    return withPhpSettings(name, isNew ? withHtaccess(name, reached, ctx) : reached, ctx);
  }
  if (id === "node") {
    if (isNew) reviewNodeCommands(name, patch, ctx);
    return withPath(name, id, patch, ctx);
  }
  if (!isNew) return patch;
  switch (id) {
    case "apache":
      return withHtaccess(name, patch, ctx);
    case "phpmyadmin":
      return withAdminLogin(patch, ctx);
    // Apps connect to this core.
    case "solr":
      return { cores: ["lando"], ...patch };
    case "elasticsearch":
      return withEnvironment(patch, { ES_JAVA_OPTS: "-Xms1025m -Xmx1025m" });
    default:
      return patch;
  }
};
