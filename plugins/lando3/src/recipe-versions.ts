/**
 * The versions a Lando 3 recipe ran when its `config` named none, or named only the software.
 *
 * Conversion keeps a version Lando 4 has. Otherwise it stays on the same software at a version Lando 4 has,
 * and reports the change.
 */
import { optionValueMatchesDescriptor } from "@lando/sdk/recipes";
import type { RecipeOptionType, RecipeSnapshot } from "@lando/sdk/schema";
import { CATALOG, resolveCatalogType } from "./catalog.ts";
import type { Lando3TranslatorPorts } from "./contract.ts";
import { type V4Wire, mapping } from "./lowering-contract.ts";

interface RecipeVersions {
  readonly php?: string;
  readonly node?: string;
  readonly database: string;
  /** What a bare name meant, where the recipe differs from the service type's own default. */
  readonly bare?: Readonly<Record<string, string>>;
}

// Lando 3.26.9.
const LANDO3_VERSIONS: Readonly<Record<string, RecipeVersions>> = {
  lamp: { php: "7.4", database: "mysql" },
  lemp: { php: "8.3", database: "mysql" },
  laravel: { php: "8.3", database: "mysql", bare: { redis: "5" } },
  symfony: { php: "8.2", database: "mysql", bare: { redis: "5" } },
  wordpress: { php: "7.4", database: "mysql" },
  backdrop: { php: "8.2", database: "mariadb:10.6" },
  joomla: { php: "7.4", database: "mysql" },
  drupal: { php: "8.3", database: "mysql", bare: { mysql: "8.0", mariadb: "10.6", postgres: "16" } },
  mean: { node: "18", database: "mongodb:7.0" },
};

const DATABASES: Readonly<Record<string, string>> = {
  mysql: "MySQL",
  mariadb: "MariaDB",
  postgres: "PostgreSQL",
  mongodb: "MongoDB",
};

export interface VersionChange {
  /** The setting that picks the version in the converted file. */
  readonly setting: string;
  readonly text: string;
  readonly isDatabase: boolean;
  /** The software the recipe's own database option does not offer. */
  readonly notOffered?: string;
}
export interface SettledVersions {
  /** Recipe `config` values to use instead of what the app wrote, or `undefined` to leave a key out. */
  readonly config: Readonly<Record<string, string | undefined>>;
  readonly databaseType: string | undefined;
  readonly changes: readonly VersionChange[];
}

const enumValues = (type: RecipeOptionType | undefined): readonly string[] =>
  type?.kind === "enum" ? type.values.filter((value) => typeof value === "string") : [];

export const settleVersions = (
  recipeId: string,
  app: {
    readonly config: V4Wire;
    readonly services: V4Wire;
    /** Whether Lando 3's defaults apply: these files name the recipe. */
    readonly isNamed: boolean;
    /** The database an earlier Lando 4 file sets on the service itself, over the recipe's option. */
    readonly databaseBelow: string | undefined;
  },
  ports: {
    readonly snapshot: Pick<RecipeSnapshot, "optionTypes" | "defaults">;
    readonly serviceFacts: Lando3TranslatorPorts["serviceFacts"];
  },
): SettledVersions => {
  const { optionTypes, defaults } = ports.snapshot;
  const lando3 = LANDO3_VERSIONS[recipeId];
  const config: Record<string, string | undefined> = {};
  const changes: VersionChange[] = [];
  if (lando3 === undefined) return { config, databaseType: undefined, changes };
  const hasOption = (key: string): boolean => Object.hasOwn(optionTypes, key);
  const accepts = (key: string, value: string): boolean => {
    const type = hasOption(key) ? optionTypes[key] : undefined;
    return type !== undefined && optionValueMatchesDescriptor(type, value);
  };
  // The app's own service or image decides its version, whatever the recipe's config says.
  const decides = (name: string): boolean => {
    const service = app.services[name];
    const { type, image, overrides } = mapping(service);
    return [type, image, mapping(overrides).image].some((own) => own !== undefined) || service === false;
  };
  const isUnset = (key: string): boolean => app.isNamed && !Object.hasOwn(app.config, key);

  for (const [key, label] of [
    ["php", "PHP"],
    ["node", "Node.js"],
  ] as const) {
    const from = lando3[key];
    if (from === undefined || !isUnset(key)) continue;
    if (accepts(key, from)) config[key] = from;
    else if (!decides("appserver"))
      changes.push({
        setting: `recipe.options.${key}`,
        text: `${label} ${from} to ${String(defaults[key])}`,
        isDatabase: false,
      });
  }
  // Every Lando 3 recipe served the app root unless `config` named a folder.
  if (hasOption("webroot") && isUnset("webroot")) config.webroot = ".";

  if (app.config.cache === "redis" && lando3.bare?.redis !== undefined) {
    const to = ports.serviceFacts.redis?.defaultVersion;
    if (to !== undefined) {
      config.cache = `redis:${to}`;
      if (!decides("cache"))
        changes.push({
          setting: "services.cache.type",
          text: `Redis ${lando3.bare.redis} to ${to}`,
          isDatabase: false,
        });
    }
  }

  const authored = app.config.database;
  // The recipe's option writes connection settings, so it follows the database the service runs.
  const requested =
    mapping(app.services.database).type ??
    (Object.hasOwn(app.config, "database") ? authored : app.isNamed ? lando3.database : undefined);
  const resolved =
    typeof requested === "string" ? resolveCatalogType(requested, ports.serviceFacts) : undefined;
  const id = resolved?._tag === "unknown-type" ? undefined : resolved?.id;
  const label = id !== undefined && Object.hasOwn(DATABASES, id) ? DATABASES[id] : undefined;
  if (typeof requested !== "string" || id === undefined || label === undefined)
    return { config, databaseType: undefined, changes };
  const named = requested.split(":")[1];
  const from = named ?? lando3.bare?.[id] ?? CATALOG[id]?.lando3Default;
  const isExact = requested !== lando3.database && named !== undefined;
  // An image the app picked has its own version, and a type with a version refuses it.
  if (mapping(mapping(app.services.database).overrides).image !== undefined && !isExact)
    return { config: { ...config, database: undefined }, databaseType: id, changes };
  const shipped = ports.serviceFacts[id]?.versions ?? [];
  const recipeDefault = typeof defaults.database === "string" ? defaults.database.split(":") : [];
  const to =
    from === undefined
      ? undefined
      : accepts("database", `${id}:${from}`) || shipped.includes(from)
        ? from
        : isExact
          ? undefined
          : (shipped.find((line) => from.startsWith(`${line}.`)) ??
            (recipeDefault[0] === id ? recipeDefault[1] : ports.serviceFacts[id]?.defaultVersion));
  // Lando 4 has no such version, so the value the app wrote is refused where it is read.
  if (from === undefined || to === undefined) return { config, databaseType: undefined, changes };
  const type = `${id}:${to}`;
  const isOffered = accepts("database", type);
  if (!hasOption("database") || isOffered) config.database = type;
  // MariaDB's connection settings also reach MySQL.
  else
    config.database =
      id === "mysql"
        ? [String(defaults.database), ...enumValues(optionTypes.database)].find((value) =>
            value.startsWith("mariadb:"),
          )
        : undefined;
  if (to !== from && !from.startsWith(`${to}.`) && !decides("database"))
    changes.push({
      setting: isOffered ? "recipe.options.database" : "services.database.type",
      text: `${label} ${from} to ${to}`,
      isDatabase: true,
      ...(hasOption("database") && !isOffered ? { notOffered: label } : {}),
    });
  const isShadowed = app.databaseBelow !== undefined && app.databaseBelow !== type;
  return {
    config,
    databaseType: hasOption("database") && (!isOffered || isShadowed) ? type : undefined,
    changes,
  };
};

const list = (items: readonly string[], word: string): string =>
  items.length < 3
    ? items.join(` ${word} `)
    : `${items.slice(0, -1).join(", ")}, ${word} ${items.at(-1) ?? ""}`;

/** One note for every version the app runs in Lando 4 that it did not run in Lando 3. */
export const versionNote = (
  changes: readonly VersionChange[],
): { readonly message: string; readonly remediation: string } => {
  const missing = changes.find(({ notOffered }) => notOffered !== undefined)?.notOffered;
  return {
    message: `Lando 4 doesn't have every version this app ran in Lando 3, so these change: ${list(
      changes.map(({ text }) => text),
      "and",
    )}.`,
    remediation: [
      ...(changes.some(({ isDatabase }) => isDatabase)
        ? ["Export the database with Lando 3 before you start this app in Lando 4."]
        : []),
      ...(missing === undefined
        ? []
        : [`The recipe's database option doesn't offer ${missing}, so services.database.type sets it.`]),
      `To use a different version, change ${list(
        changes.map(({ setting }) => setting),
        "or",
      )}.`,
    ].join(" "),
  };
};
