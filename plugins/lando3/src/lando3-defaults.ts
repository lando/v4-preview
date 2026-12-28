/**
 * What Lando 3 ran when a file left a setting out.
 *
 * An app relies on these without saying so, and Lando 4's defaults differ, so conversion writes them under
 * whatever the app sets itself. A service type's default version is in the catalog. What a recipe left out
 * joins the app's files before they convert (config-settings.ts); logins and PHP settings are added to the
 * converted services here.
 */
import { DATABASE_FAMILY_ENV_KEYS, type DatabaseFamily } from "@lando/sdk/database-creds";
import { isLandofileReset, isMergeDirective, reset } from "@lando/sdk/landofile";
import { LandofileRecipeProvenance, canonicalImageReference } from "@lando/sdk/schema";
import { DEFAULT_PASSWORD } from "@lando/sdk/secrets";
import { Schema } from "effect";
import { LANDO3_CREDS_MEMBERS, SERVES_FILES, leavesPort, readsConfigFile, typeId } from "./catalog.ts";
import { equal } from "./layer-delta-values.ts";
import { LANDO3_PATH } from "./lower-builder-options.ts";
import { numericPort, targetsPort } from "./lower-listen-port.ts";
import { type V4Wire, asList } from "./lowering-contract.ts";
import { list } from "./lowering-report.ts";
import { mapping } from "./recipe-layer-choices.ts";

/** The services every Lando 3 recipe had, under their Lando 4 names. MEAN calls its app server `api`. */
export const LANDO3_RECIPE_SERVICES = ["appserver", "api", "database"] as const;

/** The ones of one recipe, which it had whatever the app's files said. */
export const recipeServices = (recipe: string | undefined): readonly string[] =>
  recipe === undefined ? [] : [/^mean\d*$/u.test(recipe) ? "api" : "appserver", "database"];

/** Whether the service catches the mail of the ones its `mailFrom` lists. */
export const isMailServer = ({ type }: V4Wire): boolean => typeId(type) === "mailpit";

/** A PHP version Lando 4 doesn't have, and what the app runs instead where the recipe's default is too new. */
interface PhpMove {
  readonly to: string;
  /** What the app needs for it. */
  readonly needs: string;
}
interface RecipeDefaults {
  readonly php?: string;
  readonly phpMove?: PhpMove;
  /** Why an app can't move to the PHP versions Lando 4 has. */
  readonly phpRefusal?: { readonly message: string; readonly remediation: string };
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
  drupal7: {
    php: "7.4",
    phpMove: { to: "8.1", needs: "Drupal 7 supports PHP 8.1 since 7.92, so update an older site first." },
    database: "mysql",
  },
  drupal8: {
    php: "7.3",
    phpRefusal: {
      message: "Drupal 8 doesn't run on PHP 8, and Lando 4 has no PHP 7.",
      remediation:
        'Keep this app on Lando 3, or upgrade the site to Drupal 9.4 or later there. Once it runs on PHP 8.1, set php: "8.1" under config in this file, and convert again.',
    },
    database: "mysql",
  },
  drupal9: {
    php: "8.0",
    phpMove: { to: "8.1", needs: "Drupal 9 recommends PHP 8.1 since 9.4, so update an older site first." },
    database: "mysql",
  },
  drupal10: { php: "8.1", database: "mysql", bare: { postgres: "12" } },
  mean: { node: "18", database: "mongodb:7.0", tasks: { yarn: "npx --yes yarn" } },
};

/** The Drupal majors that convert to the lamp recipe, because the Lando 4 Drupal recipe starts at 11. */
export const LAMP_DRUPALS: ReadonlySet<string> = new Set(["drupal7", "drupal8", "drupal9", "drupal10"]);
/** An app on the lamp recipe that was `lamp` or one of `LAMP_DRUPALS` in Lando 3, and doesn't show which. */
export const UNKNOWN_LAMP = "lamp or drupal";
/** The task the Lando 4 Drupal recipe has, for the ones on lamp. */
const DRUSH_TASK = {
  service: "appserver",
  description: "Run Drush inside the appserver service.",
  cmd: [":drupal-local", "drush"],
  wrapper: true,
} as const;
const drushOf = ({ tooling }: V4Wire): unknown => mapping(tooling).drush;
const runsDrush = (app: V4Wire): boolean => asList(mapping(drushOf(app)).cmd)[0] === DRUSH_TASK.cmd[0];
const withDrush = (fragment: V4Wire): V4Wire => ({
  ...fragment,
  tooling: { ...mapping(fragment.tooling), drush: DRUSH_TASK },
});

/** What the recipe generates, with the task Lando 4 has only on another one, unless `below` has its own. */
export const withRecipeTasks = (fragment: V4Wire, lando3Id: string, below: V4Wire): V4Wire => {
  const isDrupal = LAMP_DRUPALS.has(lando3Id);
  const hasDrush =
    drushOf(below) === undefined ? isDrupal : runsDrush(below) && (isDrupal || lando3Id === UNKNOWN_LAMP);
  return hasDrush ? withDrush(fragment) : fragment;
};

/** What the recipe generated for a converted lamp app, with that task if the app has it. */
export const withEstablishedTasks = (fragment: V4Wire, below: V4Wire): V4Wire =>
  runsDrush(below) ? withDrush(fragment) : fragment;

export interface Lando3Login {
  readonly creds: Readonly<Record<string, string>>;
  readonly environment: Readonly<Record<string, string>>;
}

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

/** The services of an app at one point of its files, and what decides their defaults. */
export interface Lando3World {
  /** The recipe, as the Lando 3 files spell it. */
  readonly recipe: string | undefined;
  readonly services: ReadonlyMap<string, V4Wire>;
  /** Whether one of the app's own tasks, events, build steps, or commands runs in the service. */
  readonly runsCommands: (name: string) => boolean;
  /** Whether the Lando 3 files say how to publish the service. */
  readonly setsPortforward: (name: string) => boolean;
  readonly listenerPort: (type: string) => number | undefined;
  /** The versions Lando 4 has of a type. */
  readonly versionsOf: (type: string) => readonly string[];
}

interface ServiceDefaults {
  readonly creds?: Readonly<Record<string, string>>;
  readonly environment?: Readonly<Record<string, string>>;
  readonly allowOverride?: true;
  readonly ports?: readonly string[];
  readonly cores?: readonly string[];
  readonly dbClient?: string;
  readonly hosts?: readonly string[];
}

const databaseDefaults = (name: string, service: V4Wire, world: Lando3World): ServiceDefaults => {
  const family = familyOf(service.type);
  if (family === undefined) return {};
  const recipe = name === "database" ? world.recipe : undefined;
  const login = lando3Login(family, recipe);
  const native = nativeMembers(family, mapping(service.environment));
  const port = service.port ?? world.listenerPort(family);
  return {
    ...(login === undefined
      ? {}
      : { creds: Object.fromEntries(Object.entries(login.creds).filter(([member]) => !native.has(member))) }),
    ...(login === undefined || native.has("password") ? {} : { environment: login.environment }),
    // Lando 3 published a recipe's own database, so database apps on the host could connect.
    ...(recipe === undefined || world.setsPortforward(name) || port === undefined
      ? {}
      : { ports: [String(port)] }),
  };
};

const ownImageOf = ({ build, image }: V4Wire): unknown => mapping(build).context ?? image;

const compareVersions = (left: string, right: string): number =>
  left.localeCompare(right, "en", { numeric: true });

/** The version whose client Lando 4 picks for a database, or undefined where nothing tells it one. */
const clientVersionOf = ({ build, image, type }: V4Wire): string | undefined => {
  if (mapping(build).context !== undefined) return undefined;
  const reference = typeof image === "string" ? canonicalImageReference(image) : "";
  const [, id, series] = /^docker\.io\/library\/(mysql|mariadb):(\d+\.\d+)?/u.exec(reference) ?? [];
  if (series !== undefined) return series;
  // A tag such as `lts` moves from one version to the next.
  return id === "mysql" ? undefined : String(type).split(":")[1];
};

/**
 * The database client PHP gets where Lando 4 can't choose one: beside a MySQL or MariaDB of the app's own whose
 * version it can't tell or has no client for, and beside more than one version of MySQL. The newest one works
 * with older servers too.
 */
const clientFor = ({ services, versionsOf }: Lando3World): string | undefined => {
  const servers = [...services.values()].flatMap((service) => {
    const id = typeId(service.type);
    if (id !== "mysql" && id !== "mariadb") return [];
    const known = clientVersionOf(service);
    const [, tag] = /:(\d+(?:\.\d+)?)/u.exec(String(service.image ?? service.type)) ?? [];
    const isShipped = known === undefined ? id === "mariadb" : versionsOf(id).includes(known);
    return [{ id, version: known ?? tag, isUndecided: ownImageOf(service) !== undefined && !isShipped }];
  });
  const ofMysql = servers.filter(({ id }) => id === "mysql");
  const isMixed = new Set(ofMysql.map(({ version }) => version)).size > 1;
  const chosen = ofMysql.some(({ isUndecided }) => isUndecided) || isMixed ? ofMysql : [];
  const unshipped = servers.filter(({ id, isUndecided }) => id === "mariadb" && isUndecided);
  const [first] = chosen.length > 0 ? chosen : unshipped;
  if (first === undefined) return undefined;
  const wanted = (chosen.length > 0 ? chosen : unshipped)
    .flatMap(({ version }) => version ?? [])
    .toSorted(compareVersions)
    .at(-1);
  const shipped = versionsOf(first.id).toSorted(compareVersions);
  const version =
    (wanted === undefined ? undefined : shipped.find((item) => compareVersions(item, wanted) >= 0)) ??
    (wanted === undefined ? shipped[0] : shipped.at(-1));
  return version === undefined ? undefined : `${first.id}:${version}`;
};

export const isMysql = ({ type }: V4Wire): boolean => ["mysql", "mariadb"].includes(typeId(type));

/** Lando 3's phpMyAdmin signed in as root, so it showed every database whatever the app's own login was. */
const adminLogin = ({ hosts }: V4Wire, { services }: Lando3World): ServiceDefaults => {
  // Lando 4 finds the app's MySQL databases itself, and refuses to look when there are none.
  if ((hosts === undefined || equal(hosts, ["database"])) && ![...services.values()].some(isMysql))
    return { hosts: ["database"], creds: { user: "root", password: "" } };
  const isNamed = hosts !== undefined;
  const [host] = isNamed ? [hosts].flat().filter((host) => typeof host === "string") : ["database"];
  const service = mapping(services.get(String(host)));
  if (familyOf(service.type) === undefined) {
    // Another host still has whatever login Lando 3 used.
    if (isNamed) return { creds: { user: "root", password: "" } };
    // Without a service called database it reached none, and Lando 4 finds the app's own. It takes one login for
    // all of them.
    return [...services.values()].filter(isMysql).length > 1
      ? { creds: { user: "root", password: DEFAULT_PASSWORD } }
      : {};
  }
  const { MYSQL_ROOT_PASSWORD, MARIADB_ROOT_PASSWORD } = mapping(service.environment);
  const password =
    mapping(service.creds).rootPassword ?? MYSQL_ROOT_PASSWORD ?? MARIADB_ROOT_PASSWORD ?? DEFAULT_PASSWORD;
  return { creds: { user: "root", password: String(password) } };
};

/** Lando 3's Apache read .htaccess files, which carry the rewrite rules of most PHP apps. */
const readsHtaccess = ({ build, command, entrypoint, image, via }: V4Wire): ServiceDefaults =>
  // Lando 4 refuses the setting for a server it does not configure.
  [mapping(build).context, command, entrypoint, image].some((own) => own !== undefined) ||
  (via !== undefined && via !== "apache")
    ? {}
    : { allowOverride: true };

/** Where Lando 3 and Lando 4 mount an app's own PHP settings. */
const PHP_INI_DIR = "/usr/local/etc/php/";
const hasOwnPhpSettings = ({ configFiles, mounts }: V4Wire): boolean =>
  mapping(configFiles).php !== undefined ||
  asList(mounts).some((mount) => String(mapping(mount).target).startsWith(PHP_INI_DIR));

/** Commands the app's own packages install, such as phpunit or gulp, ran by name in Lando 3. */
const pathOf = (type: string): string =>
  // Lando 4 has no /helpers.
  (LANDO3_PATH[type] ?? []).filter((directory) => directory !== "/helpers").join(":");

/** The mail server's address on the services Lando 3's Mailpit told. The last of two mail servers won. */
const mailDefaults = (name: string, service: V4Wire, { services }: Lando3World) => {
  if (service.type === undefined) return {};
  const [host, inbox] =
    [...services].findLast(
      ([, server]) =>
        isMailServer(server) &&
        server.mailFrom !== false &&
        asList(server.mailFrom ?? ["appserver"])
          .map(String)
          .includes(name),
    ) ?? [];
  const own = mapping(service.environment).MAIL_HOST;
  return host === undefined || (own !== undefined && own !== host)
    ? {}
    : { MAIL_HOST: host, MAIL_PORT: String(mapping(inbox).port ?? 1025) };
};

/** The service without the mail address an earlier conversion gave it, which follows the mail server. */
const withoutOldMail = (service: V4Wire, patch: V4Wire, { environment = {} }: ServiceDefaults): V4Wire => {
  const isOld = ([name, value]: readonly [string, unknown]) =>
    name.startsWith("MAIL_") && value === environment[name] && mapping(patch.environment)[name] === undefined;
  return service.environment === undefined
    ? service
    : {
        ...service,
        environment: Object.fromEntries(
          Object.entries(mapping(service.environment)).filter((entry) => !isOld(entry)),
        ),
      };
};

/** What Lando 3 ran on a service, as far as its settings and the app around it decide that. */
export const lando3Defaults = (name: string, service: V4Wire, world: Lando3World): ServiceDefaults => {
  const id = typeId(service.type);
  const own = ((): ServiceDefaults => {
    switch (id) {
      case "php": {
        const dbClient = ownImageOf(service) === undefined ? clientFor(world) : undefined;
        return {
          ...readsHtaccess(service),
          ...(dbClient === undefined ? {} : { dbClient }),
          // A copy of Lando 3's own file reads this.
          ...(hasOwnPhpSettings(service) ? { environment: { PHP_MEMORY_LIMIT: "1G" } } : {}),
        };
      }
      case "apache":
        return readsHtaccess(service);
      case "phpmyadmin":
        return adminLogin(service, world);
      // Apps connect to this core.
      case "solr":
        return { cores: ["lando"] };
      case "elasticsearch":
        return { environment: { ES_JAVA_OPTS: "-Xms1025m -Xmx1025m" } };
      default:
        return databaseDefaults(name, service, world);
    }
  })();
  return {
    ...own,
    environment: {
      ...own.environment,
      ...((id === "php" || id === "node") && world.runsCommands(name) ? { PATH: pathOf(id) } : {}),
      ...mailDefaults(name, service, world),
    },
  };
};

/** The recipe whose name conversion gave a database, if the login still shows it. */
const recipeInLogin = (id: string, { creds }: V4Wire): string | undefined => {
  // An app can call its database anything, so that name decides only when the rest says nothing.
  const { user, password, database } = mapping(creds);
  return [user, password, database]
    .map(String)
    .find(
      (value) =>
        (id === "lamp" && LAMP_DRUPALS.has(value)) ||
        (value.startsWith(id) && /^\d*$/u.test(value.slice(id.length))),
    );
};
export const spelledRecipe = (id: string | undefined, database: V4Wire): string | undefined =>
  id === undefined ? undefined : (recipeInLogin(id, database) ?? id);

/** A recipe by its Lando 4 id, and by the one that the tables of Lando 3 recipes have. */
export interface AppRecipe {
  readonly recipeId: string;
  readonly lando3Id: string;
}

/** The recipe of an app that is already converted. `named` is the one a file above it says it has. */
export const establishedAppRecipe = (
  { recipe, services, tooling }: V4Wire,
  named: string | undefined,
): AppRecipe | undefined => {
  if (!Schema.is(LandofileRecipeProvenance)(recipe)) return undefined;
  const { id } = recipe;
  if (id !== "lamp") return { recipeId: id, lando3Id: id };
  const spelled = recipeInLogin(id, mapping(mapping(services).database));
  // Every converted Drupal has a drush task, so only an app without one shows what it was.
  const hasDrush = drushOf({ tooling }) !== undefined;
  if (spelled !== undefined && (LAMP_DRUPALS.has(spelled) ? hasDrush : !runsDrush({ tooling })))
    return { recipeId: id, lando3Id: spelled };
  const wasLamp = !hasDrush && (named === id || LAMP_DRUPALS.has(named ?? ""));
  return { recipeId: id, lando3Id: wasLamp ? id : UNKNOWN_LAMP };
};

/** The login conversion gave a recipe's database. */
export const lando3LoginOf = (database: V4Wire, recipeId: unknown): Readonly<Record<string, string>> => {
  const family = familyOf(database.type);
  const recipe = spelledRecipe(typeof recipeId === "string" ? recipeId : undefined, database);
  return family === undefined ? {} : (lando3Login(family, recipe)?.creds ?? {});
};

/** Settings Lando 4 takes only on some types. Lando 3 ignored another type's. */
const SETTING_OWNERS: Readonly<Record<string, readonly string[]>> = {
  allowOverride: ["php", "apache"],
  creds: [...Object.keys(DATABASE_FAMILY_ENV_KEYS), "redis", "phpmyadmin"],
  webroot: [...SERVES_FILES],
  uploadDirs: ["php"],
  via: ["php"],
  xdebug: ["php"],
  composer: ["php"],
  framework: ["php"],
  extensions: ["php"],
  globals: ["node"],
  cores: ["solr"],
  mailFrom: ["mailpit"],
  maxMessages: ["mailpit"],
  hosts: ["phpmyadmin"],
  backend: ["varnish"],
};

const COMPOSE_SETTINGS = ["image", "command", "entrypoint"];
const isCompose = ({ type }: V4Wire): boolean => ["compose", "lando"].includes(typeId(type));

/**
 * What to remove from a service that gets another type: the settings only the one it had takes. One that got it
 * from an earlier file can still inherit the PHP extensions of a recipe option this file turns on.
 */
export const leftBehind = (
  inherited: V4Wire,
  {
    type,
    configFiles,
    listenerPort,
  }: { readonly type: unknown; readonly configFiles: unknown; readonly listenerPort: number | undefined },
): V4Wire => {
  const id = typeId(type);
  if (inherited.type === undefined) return {};
  if (typeId(inherited.type) === id)
    return id === "php" || inherited.extensions === undefined ? {} : { extensions: reset() };
  const keys = [
    ...Object.entries(SETTING_OWNERS)
      .filter(([, owners]) => !owners.includes(id))
      .map(([key]) => key),
    // Lando 3 read these from `services`, which only type: compose has.
    ...(isCompose(inherited) ? COMPOSE_SETTINGS : []),
  ].filter((key) => inherited[key] !== undefined);
  const files = Object.keys(mapping(inherited.configFiles)).filter((slot) => !readsConfigFile(id, slot));
  return {
    ...Object.fromEntries(
      [...keys, ...(leavesPort(inherited, id, listenerPort) ? ["port"] : [])].map((key) => [key, reset()]),
    ),
    ...(files.length === 0
      ? {}
      : {
          configFiles:
            configFiles === undefined
              ? reset()
              : { ...Object.fromEntries(files.map((slot) => [slot, reset()])), ...mapping(configFiles) },
        }),
  };
};

/** Lando 3 added the ports of each file to the ones below, and published `portforward` in one place only. */
const joinedPorts = (
  patch: V4Wire,
  {
    inherited,
    before,
    after,
    forwarded,
  }: { inherited: V4Wire; before: ServiceDefaults; after: ServiceDefaults; forwarded: number | undefined },
): readonly unknown[] => {
  const held = asList(inherited.ports);
  const old = before.ports ?? [];
  const holdsDefault = old.every((port) => held.includes(port));
  return [
    ...(holdsDefault
      ? (after.ports ?? []).filter(
          (port) => !held.some((other) => namesHostPort(other) && targetsPort([other], Number(port))),
        )
      : []),
    ...held.filter(
      (port) =>
        !(holdsDefault && old.some((own) => own === port)) &&
        !(forwarded !== undefined && targetsPort([port], forwarded)),
    ),
    ...asList(patch.ports),
  ].filter((port, index, all) => all.indexOf(port) === index);
};

/**
 * What to add to the app's own `patch` so that the service runs what Lando 3 ran. A setting that still holds
 * the default it had `before` follows the service to its new one. Any other value is somebody's own.
 */
const followDefaults = (
  patch: V4Wire,
  input: {
    readonly id: string;
    /** Set when the service gets another type. */
    readonly oldType: unknown;
    readonly inherited: V4Wire;
    readonly before: ServiceDefaults;
    readonly after: ServiceDefaults;
    readonly forwarded: number | undefined;
  },
): V4Wire => {
  const { id, oldType, inherited, before, after } = input;
  const changed: Record<string, unknown> = {};
  const read = Object.hasOwn(LANDO3_CREDS_MEMBERS, id) ? (LANDO3_CREDS_MEMBERS[id] ?? []) : [];
  for (const key of ["creds", "environment"] as const) {
    const [held, own] = [mapping(inherited[key]), mapping(patch[key])];
    const [old, next] = [before[key] ?? {}, after[key] ?? {}];
    const isUnread = (member: string) => oldType !== undefined && key === "creds" && !read.includes(member);
    const members = [...new Set([...Object.keys(old), ...Object.keys(next), ...Object.keys(held)])].filter(
      (member) =>
        !Object.hasOwn(own, member) &&
        held[member] !== next[member] &&
        (isUnread(member) || (held[member] === old[member] && old[member] !== next[member])),
    );
    if (members.length === 0) continue;
    const isGone =
      Object.keys(own).length === 0 &&
      members.every((member) => next[member] === undefined) &&
      Object.keys(held).every((member) => members.includes(member));
    changed[key] = isGone
      ? reset()
      : { ...Object.fromEntries(members.map((member) => [member, next[member] ?? reset()])), ...own };
  }
  for (const key of ["allowOverride", "cores", "dbClient", "hosts"] as const)
    if (patch[key] === undefined && equal(inherited[key], before[key]) && !equal(before[key], after[key]))
      changed[key] = after[key] ?? reset();
  const ports = joinedPorts(patch, input);
  if (!equal(ports, asList(patch.ports ?? inherited.ports)))
    changed.ports = ports.length === 0 ? reset() : ports;
  return Object.keys(changed).length === 0 ? patch : { ...patch, ...changed };
};

export interface DefaultsContext {
  /** The app the Lando 4 files below make. It has no service that only the Lando 3 files or their recipe define. */
  readonly established: Lando3World;
  /** What the service has without the Lando 3 files' own settings: from those files and the recipe. */
  readonly inherited: V4Wire;
  /** The app with the Lando 3 files on top. */
  readonly effective: Lando3World;
  /** `about` is the setting of the service the note is for, when the app sets it. */
  readonly report: (
    kind: "generated" | "needs-review",
    about: "command" | "creds" | "environment" | "hosts" | "ports" | "type" | "volumes",
    message: string,
    remediation: string,
  ) => void;
}

/** What to say about a database whose login Lando 4 cannot leave as it was. */
const reviewLogin = (
  name: string,
  patch: V4Wire,
  { creds = {} }: ServiceDefaults,
  { effective, report }: DefaultsContext,
): void => {
  const service = mapping(effective.services.get(name));
  const family = familyOf(service.type);
  if (family === undefined) return;
  if (family === "mongodb") {
    report(
      "needs-review",
      "creds",
      `Lando 3 ran ${name} without a login. Lando 4 always gives MongoDB one.`,
      `Add the login to the app's MongoDB connection, with authSource=admin. lando info ${name} shows it, and services.${name}.creds changes it.`,
    );
    return;
  }
  const isWritten = Object.keys(creds).some((member) => !Object.hasOwn(mapping(patch.creds), member));
  const kept = `Kept the login Lando 3 gave ${name} where this app sets none.`;
  const change = `To use another login, change services.${name}.creds.`;
  if (
    (family === "mysql" || family === "mariadb") &&
    !nativeMembers(family, mapping(service.environment)).has("rootPassword")
  )
    report(
      "needs-review",
      "creds",
      `${isWritten ? `${kept} ` : ""}Its root user had no password in Lando 3, and has the password ${DEFAULT_PASSWORD} in Lando 4.`,
      `If the app or a script signs in as root, give it that password.${isWritten ? ` ${change}` : ""}`,
    );
  else if (isWritten) report("generated", "creds", kept, change);
};

/** The nginx services in front of one. */
const nginxOf = (name: string, { services }: Lando3World): readonly string[] =>
  [...services].flatMap(([service, { backend, type }]) =>
    typeId(type) === "nginx" && backend === name ? [service] : [],
  );

const isRecipeService = (name: string, { recipe }: Lando3World): boolean =>
  recipeServices(recipe).includes(name);

/** What stays of the type an established file gave the service, and may mean nothing to the new one. */
const reviewOtherType = (
  name: string,
  { below, patch }: { readonly below: V4Wire; readonly patch: V4Wire },
  id: string,
  { established, effective, report }: DefaultsContext,
): void => {
  // This file takes the service away.
  if (id === "") return;
  const server = effective.services.get(name) ?? {};
  const told = isMailServer(server) ? asList(server.mailFrom) : [];
  const users = [...effective.services].flatMap(([other, { backend, environment, hosts }]) =>
    other !== name &&
    (told.includes(other) || [backend, mapping(environment).MAIL_HOST, ...asList(hosts)].includes(name))
      ? [`services.${other}`]
      : [],
  );
  const old = typeId(below.type);
  const companions = id === "php" ? [] : nginxOf(name, established);
  const ownSettings = isCompose(below) ? COMPOSE_SETTINGS.filter((key) => below[key] !== undefined) : [];
  const gone = Object.entries(patch).flatMap(([key, value]) =>
    isLandofileReset(value) && below[key] !== undefined && !ownSettings.some((own) => own === key)
      ? [key]
      : [],
  );
  const kept = ["mounts", ...(isCompose(below) ? ["environment", "volumes"] : [])].filter(
    (key) => below[key] !== undefined && !gone.includes(key),
  );
  report(
    "needs-review",
    "type",
    [
      `An earlier file ran ${name} as ${old}.`,
      ...(gone.length === 0
        ? []
        : [
            `${id} doesn't use its ${list(gone)}, so ${gone.length === 1 ? "that was" : "those were"} removed.`,
          ]),
      ...companions.map(
        (service) =>
          `services.${service}, the nginx in front of it, was removed too, and its addresses go to ${name}.`,
      ),
      ...(kept.length === 0 ? [] : [`Its ${list(kept)} stayed.`]),
      `Converting that file left out what Lando 3 ignored there, which ${id} may use.`,
    ].join(" "),
    [
      `Compare ${[`services.${name}`, ...users].join(", ")} with the app's Lando 3 files.`,
      ...(kept.length === 0
        ? []
        : [`Remove what ${id} doesn't need from ${list(kept.map((key) => `services.${name}.${key}`))}.`]),
      ...(companions.length === 0 ? [] : [`Set services.${name}.port if ${name} doesn't listen on port 80.`]),
      ...(id === "php"
        ? [
            `If one set via: nginx, set it here again, which adds services.${name}-nginx and moves these addresses to services.${name}-nginx.routes.`,
          ]
        : []),
    ].join(" "),
  );
  if (ownSettings.length > 0)
    report(
      "needs-review",
      "type",
      `An earlier file ran ${name} from its own Compose settings. Its ${list(ownSettings)} went, because Lando 3 ignored them for ${id}.`,
      `If an earlier file set them under overrides, set them on services.${name} here too.`,
    );
  if (id === "php" && isRecipeService(name, effective))
    report(
      "needs-review",
      "type",
      `An earlier file made ${name} a ${typeId(below.type)} service, which took away what the recipe gives PHP.`,
      `Compare services.${name} with the recipe's, and set what is missing here, such as port, routes, and uploadDirs.`,
    );
  if (id === "compose" && below.port !== undefined)
    report(
      "needs-review",
      "type",
      `An earlier file set services.${name}.port, which services.${name}.routes go to.`,
      `Remove it if ${id} listens on another port, and give the routes that one.`,
    );
  if (
    familyOf(below.type) !== undefined &&
    familyOf(effective.services.get(name)?.type) === undefined &&
    lando3Defaults(name, below, established).ports !== undefined
  )
    report(
      "needs-review",
      "type",
      `${name} is no longer a database, so the port Lando 3 published for it is gone.`,
      `To publish a port of ${id}, list it under services.${name}.ports. If the app listens on another port than Lando 4's for ${id}, set services.${name}.port.`,
    );
};

/** A port a file already converted publishes, which the service no longer listens on. */
const reviewPublishedPort = (
  name: string,
  below: V4Wire,
  { established, effective, inherited, report }: DefaultsContext,
): void => {
  const portOf = ({ port, type }: V4Wire) => numericPort(port) ?? effective.listenerPort(typeId(type));
  const [before, after] = [portOf(below), portOf(mapping(effective.services.get(name)))];
  if (
    before === undefined ||
    after === undefined ||
    before === after ||
    effective.setsPortforward(name) ||
    !targetsPort(inherited.ports, before)
  )
    return;
  if (equal(inherited.ports, lando3Defaults(name, below, established).ports)) {
    if (typeId(below.type) === typeId(effective.services.get(name)?.type))
      report(
        "needs-review",
        "ports",
        `An earlier file publishes port ${before} of ${name} in services.${name}.ports. It listens on ${after} now, so this publishes that instead.`,
        `If the app needs both, list ${before} here too.`,
      );
    return;
  }
  report(
    "needs-review",
    "type",
    `An earlier file publishes port ${before} of ${name}, which now listens on ${after}.`,
    `Set the container port under services.${name}.ports to ${after}.`,
  );
};

const reviewPhpSettings = (name: string, patch: V4Wire, { effective, report }: DefaultsContext): void => {
  const service = mapping(effective.services.get(name));
  if (!hasOwnPhpSettings(service)) {
    if (mapping(patch.environment).PHP_MEMORY_LIMIT !== undefined)
      report(
        "needs-review",
        "environment",
        `Lando 3's PHP settings read PHP_MEMORY_LIMIT on ${name}. Lando 4's don't, and its limit is 1G.`,
        `If the app needs another limit, set memory_limit under services.${name}.ini, or in a PHP settings file.`,
      );
  } else if (hasOwnPhpSettings(patch) && service.ini !== undefined)
    report(
      "needs-review",
      "volumes",
      `An earlier file sets PHP settings under services.${name}.ini, which win over this app's own PHP settings file.`,
      `Remove from services.${name}.ini what the file should decide.`,
    );
};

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

const INSTALLS_PACKAGES =
  /\b(?:npm|yarn|pnpm|bun)\s+(?:install|ci|i)\b(?!.*\s(?:-g|--global)\b)|\b(?:yarn|pnpm)\s*(?:$|[";&|])/u;

/** The Node.js images that come without Yarn. Lando 3 installed it there. */
const WITHOUT_YARN = /^node:(?:lts|2[6-9]|[3-9]\d)/u;

/** What a Node.js service's own commands miss in Lando 4. */
const reviewNodeCommands = (
  name: string,
  { appMount, build, command, globals, type }: V4Wire,
  ctx: Pick<DefaultsContext, "report">,
): void => {
  const { app, prepare } = mapping(build);
  const commands = [prepare, app, command].flat().map((step) => JSON.stringify(step) ?? "");
  // The recipe's own command installs packages first.
  if (command !== undefined && appMount !== false && !commands.some((text) => INSTALLS_PACKAGES.test(text)))
    ctx.report(
      "needs-review",
      "command",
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
      "command",
      `${name} runs yarn, which Node.js 26 and later images don't include.`,
      `Name the Yarn version as packageManager in package.json, or add yarn to services.${name}.globals.`,
    );
  if (commands.some((text) => text.includes("/var/www")))
    ctx.report(
      "needs-review",
      "command",
      `Lando 3 kept ${name}'s files in /var/www across rebuilds. Lando 4 doesn't.`,
      `Use a folder under /app, or a volume mounted at /var/www in services.${name}.volumes.`,
    );
};

const namesHostPort = (port: unknown): boolean =>
  typeof port === "string" ? port.includes(":") : mapping(port).published !== undefined;

/** `portforward: true` asks for any host port, so one an earlier file already picked does. */
const withoutSecondForward = (
  name: string,
  { ports, ...patch }: V4Wire,
  forwarded: number,
  { inherited, report }: DefaultsContext,
): V4Wire | undefined => {
  const isForward = (port: unknown) => targetsPort([port], forwarded);
  if (
    !asList(inherited.ports).some((port) => isForward(port) && namesHostPort(port)) ||
    // Without a port of its own, this file takes the publication away.
    !asList(ports).some(isForward) ||
    asList(ports).some((port) => isForward(port) && namesHostPort(port))
  )
    return undefined;
  report(
    "needs-review",
    "ports",
    `An earlier file already publishes port ${forwarded} of ${name}, so it keeps that host port.`,
    `For another one, change services.${name}.ports in the earlier file.`,
  );
  const rest = asList(ports).filter((port) => !isForward(port));
  return rest.length === 0 ? patch : { ...patch, ports: rest };
};

/** What conversion chose for the service because of the databases around it. */
const reviewChoices = (
  name: string,
  {
    patch,
    before,
    after,
  }: { readonly patch: V4Wire; readonly before: ServiceDefaults; readonly after: ServiceDefaults },
  { inherited, report }: DefaultsContext,
): void => {
  const isChosen = (key: "dbClient" | "hosts") =>
    patch[key] === undefined && equal(inherited[key], before[key]) && !equal(before[key], after[key]);
  if (isChosen("dbClient") && after.dbClient !== undefined)
    report(
      "needs-review",
      "type",
      `Gave ${name} the ${after.dbClient} client, because Lando 4 can't tell which one this app's database images need.`,
      `If the app runs database commands in ${name} and they fail, set another version in services.${name}.dbClient, or false for none.`,
    );
  if (
    patch.hosts !== undefined &&
    !isLandofileReset(patch.hosts) &&
    before.hosts !== undefined &&
    equal(inherited.hosts, before.hosts) &&
    !equal(patch.hosts, before.hosts)
  )
    report(
      "needs-review",
      "hosts",
      `An earlier file has database under services.${name}.hosts, which conversion also writes for an app without a MySQL database. This replaces it.`,
      `If the app's author listed it, add database to services.${name}.hosts here too.`,
    );
  if (!isChosen("hosts")) return;
  if (after.hosts === undefined)
    report(
      "needs-review",
      "type",
      `${name} now shows every MySQL and MariaDB database of the app, so services.${name}.hosts was removed.`,
      `To show only one, list it under services.${name}.hosts.`,
    );
  else
    report(
      "needs-review",
      "hosts",
      `${name} looks for a service called database, as in Lando 3, and this app has no MySQL or MariaDB there.`,
      `List the database's host under services.${name}.hosts, or remove ${name}.`,
    );
};

/** Lando 3 let the image's own variables win over `creds`. Lando 4 takes one or the other. */
const withoutSecondLogin = (
  name: string,
  patch: V4Wire,
  { effective, inherited, report }: DefaultsContext,
): V4Wire => {
  const service = mapping(effective.services.get(name));
  const family = familyOf(service.type);
  if (family === undefined) return patch;
  const { creds, ...rest } = patch;
  const [own, held] = [mapping(creds), mapping(inherited.creds)];
  const members = [...nativeMembers(family, mapping(service.environment))].filter(
    (member) => (own[member] ?? held[member]) !== undefined && !isMergeDirective(own[member]),
  );
  if (members.length === 0) return patch;
  if (members.some((member) => mapping(service.creds)[member] !== undefined))
    report(
      "needs-review",
      "creds",
      `The environment of ${name} sets its login too, and Lando 3 used that, so creds.${members.join(" and creds.")} went.`,
      `To set the login in one place, move it from services.${name}.environment to services.${name}.creds.`,
    );
  const settled = {
    ...Object.fromEntries(Object.entries(own).filter(([member]) => !members.includes(member))),
    ...Object.fromEntries(
      members.filter((member) => held[member] !== undefined).map((member) => [member, reset()]),
    ),
  };
  return Object.keys(settled).length === 0 ? rest : { ...rest, creds: settled };
};

/** A service's settings with what Lando 3 ran, under what the app sets. */
export const withLando3Defaults = (name: string, patch: V4Wire, ctx: DefaultsContext): V4Wire => {
  const { established, effective, inherited } = ctx;
  const below = established.services.get(name);
  const service = mapping(effective.services.get(name));
  const before = below === undefined ? {} : lando3Defaults(name, below, established);
  const after = lando3Defaults(name, withoutOldMail(service, patch, before), effective);
  const id = typeId(service.type);
  const oldType = below?.type ?? inherited.type;
  const listener = effective.listenerPort(typeId(oldType));
  if (id === "php") reviewPhpSettings(name, patch, ctx);
  if (below !== undefined && typeId(below.type) !== id) reviewOtherType(name, { below, patch }, id, ctx);
  if (below !== undefined) reviewPublishedPort(name, below, ctx);
  if (below?.via === "cli" && service.via !== "cli") {
    const [web = name] = nginxOf(name, effective);
    ctx.report(
      "needs-review",
      "type",
      `An earlier file ran ${name} with via: cli, so it has no address.`,
      `If it serves pages now, add the address in services.${web}.routes, its upload folders in services.${web}.uploadDirs, and the port in services.${name}.port when it is not the default.`,
    );
  }
  if (typeId(below?.type) !== id) {
    reviewLogin(name, patch, after, ctx);
    if (id === "node") reviewNodeCommands(name, patch, ctx);
  }
  const forwarded = effective.setsPortforward(name) ? (numericPort(inherited.port) ?? listener) : undefined;
  const single = forwarded === undefined ? undefined : withoutSecondForward(name, patch, forwarded, ctx);
  reviewChoices(name, { patch, before, after }, ctx);
  const settled = followDefaults(single ?? patch, {
    id,
    oldType: typeId(oldType) === id ? undefined : oldType,
    inherited,
    before,
    after,
    forwarded: single === undefined ? forwarded : undefined,
  });
  return withoutSecondLogin(name, settled, ctx);
};
