/**
 * The versions a Lando 3 recipe ran when its `config` named none, or named only the software.
 *
 * Conversion keeps a version Lando 4 has. Otherwise it stays on the same software at a version Lando 4 has,
 * and reports the change.
 */
import { optionValueMatchesDescriptor } from "@lando/sdk/recipes";
import type { RecipeOptionType, RecipeSnapshot } from "@lando/sdk/schema";
import { CATALOG, isVersionChange, resolveCatalogType } from "./catalog.ts";
import type { Lando3TranslatorPorts } from "./contract.ts";
import { LANDO3_RECIPES } from "./lando3-defaults.ts";
import { type V4Wire, hasOwnImage } from "./lowering-contract.ts";
import { list } from "./lowering-report.ts";
import { mapping } from "./recipe-layer-choices.ts";
import { lando3Webroot } from "./unmounted-app.ts";

const DATABASES: Readonly<Record<string, string>> = {
  mysql: "MySQL",
  mariadb: "MariaDB",
  postgres: "PostgreSQL",
  mongodb: "MongoDB",
};
const NAMES: Readonly<Record<string, string>> = {
  ...DATABASES,
  dotnet: ".NET",
  mssql: "SQL Server",
  node: "Node.js",
  php: "PHP",
};
const nameOf = (id: string): string => NAMES[id] ?? `${id.charAt(0).toUpperCase()}${id.slice(1)}`;

type ServiceFacts = Lando3TranslatorPorts["serviceFacts"];
/** `lts` alone does not say which release the app moves to. */
const nameVersion = (serviceFacts: ServiceFacts, id: string, version: string): string => {
  const lts = serviceFacts[id]?.lts;
  return version === "lts" && lts !== undefined ? `${lts} (lts)` : version;
};

/** The version changes of the services whose own type names no version. A recipe settles only the types it sets. */
export const serviceVersionChanges = (
  services: V4Wire,
  serviceFacts: ServiceFacts,
): readonly (VersionChange & { readonly service: string })[] =>
  Object.entries(services).flatMap(([service, value]) => {
    const settings = mapping(value);
    if (typeof settings.type !== "string") return [];
    const resolution = resolveCatalogType(settings.type, serviceFacts, "legacy", hasOwnImage(settings));
    if (settings.api === 4 || !isVersionChange(resolution)) return [];
    const { id, lando3Default, version } = resolution;
    return [
      {
        service,
        setting: `services.${service}.type`,
        text: `${nameOf(id)} ${lando3Default} to ${nameVersion(serviceFacts, id, version)}`,
        isDatabase: Object.hasOwn(DATABASES, id) || id === "mssql",
      },
    ];
  });

export interface VersionChange {
  /** The setting that picks the version in the converted file. */
  readonly setting: string;
  readonly text: string;
  readonly isDatabase: boolean;
  /** The software the recipe's own database option does not offer. */
  readonly notOffered?: string;
  /** What the app has to have for the new version. */
  readonly needs?: string;
}
export interface SettledVersions {
  /** Recipe `config` values to use instead of what the app wrote, or `undefined` to leave a key out. */
  readonly config: Readonly<Record<string, string | undefined>>;
  readonly databaseType: string | undefined;
  readonly changes: readonly VersionChange[];
  /** Why the app can't run on any version Lando 4 has. */
  readonly refusal?: { readonly message: string; readonly remediation: string };
}

const enumValues = (type: RecipeOptionType | undefined): readonly string[] =>
  type?.kind === "enum" ? type.values.filter((value) => typeof value === "string") : [];

export const settleVersions = (
  lando3Id: string,
  app: {
    readonly config: V4Wire;
    readonly services: V4Wire;
    /** Whether Lando 3's defaults apply: these files name the recipe. */
    readonly isNamed: boolean;
    /** The database an earlier Lando 4 file sets on the service itself, over the recipe's option. */
    readonly databaseBelow: string | undefined;
    /** The recipe's database option in the file before this one. */
    readonly optionBelow?: string | undefined;
  },
  ports: {
    readonly snapshot: Pick<RecipeSnapshot, "optionTypes" | "defaults">;
    readonly serviceFacts: Lando3TranslatorPorts["serviceFacts"];
  },
): SettledVersions => {
  const { optionTypes, defaults } = ports.snapshot;
  const lando3 = LANDO3_RECIPES[lando3Id];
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

  const { phpMove, phpRefusal } = lando3;
  /** Whether the app names a PHP version Lando 4 has, or brings an image of its own. */
  const keepsPhp = (): boolean => {
    const { type, image, overrides } = mapping(app.services.appserver);
    if (image !== undefined || mapping(overrides).image !== undefined) return true;
    if (type === undefined) return accepts("php", String(app.config.php));
    const resolved = resolveCatalogType(String(type), ports.serviceFacts);
    return resolved._tag === "resolved" && !isVersionChange(resolved);
  };
  const refusal = app.isNamed && phpRefusal !== undefined && !keepsPhp() ? phpRefusal : undefined;
  // Nothing is written then, so no other message is about this version.
  const refused = refusal === undefined ? {} : { refusal };
  if (refusal !== undefined) config.php = String(defaults.php);

  for (const key of ["php", "node"] as const) {
    const from = lando3[key];
    if (from === undefined || !isUnset(key) || (key === "php" && refusal !== undefined)) continue;
    if (accepts(key, from)) config[key] = from;
    else {
      const move = key === "php" ? phpMove : undefined;
      if (move !== undefined) config[key] = move.to;
      if (!decides("appserver"))
        changes.push({
          setting: `recipe.options.${key}`,
          text: `${nameOf(key)} ${from} to ${move?.to ?? nameVersion(ports.serviceFacts, key, String(defaults[key]))}`,
          isDatabase: false,
          ...(move === undefined ? {} : { needs: move.needs }),
        });
    }
  }
  // Every Lando 3 recipe served the app root unless `config` named a folder.
  if (hasOption("webroot") && isUnset("webroot")) config.webroot = ".";
  if (hasOption("webroot") && typeof app.config.webroot === "string")
    config.webroot = String(lando3Webroot(app.config.webroot));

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

  const optionFor = (id: string) =>
    enumValues(optionTypes.database).find((value) => value.startsWith(`${id}:`));
  const authored = app.config.database;
  // The recipe's option writes connection settings, so it follows the database the service runs.
  const own = mapping(app.services.database).type;
  const requested =
    own ?? (Object.hasOwn(app.config, "database") ? authored : app.isNamed ? lando3.database : undefined);
  const resolved =
    typeof requested === "string" ? resolveCatalogType(requested, ports.serviceFacts) : undefined;
  const id = resolved?._tag === "unknown-type" ? undefined : resolved?.id;
  const label = id !== undefined && Object.hasOwn(DATABASES, id) ? DATABASES[id] : undefined;
  /** For a database the recipe doesn't offer: the one Lando 3's recipe had. */
  const offered = (): string | undefined => {
    if (app.optionBelow !== undefined) return app.optionBelow;
    const { database: _database, ...unset } = app.config;
    return settleVersions(
      lando3Id,
      { ...app, config: unset, services: { ...app.services, database: undefined } },
      ports,
    ).config.database;
  };
  const unsettled = (): SettledVersions => {
    const database = own === undefined ? undefined : (optionFor(id ?? "") ?? offered());
    return {
      config: database === undefined ? config : { ...config, database },
      databaseType: undefined,
      changes,
      ...refused,
    };
  };
  if (typeof requested !== "string" || id === undefined || label === undefined) return unsettled();
  const named = requested.split(":")[1];
  const from = named ?? (own === undefined ? lando3.bare?.[id] : undefined) ?? CATALOG[id]?.lando3Default;
  const isExact = requested !== lando3.database && named !== undefined;
  // An image the app picked has its own version, and a type with a version refuses it.
  if (mapping(mapping(app.services.database).overrides).image !== undefined && !isExact)
    return { config: { ...config, database: optionFor(id) }, databaseType: id, changes, ...refused };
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
  if (from === undefined || to === undefined) return unsettled();
  const type = `${id}:${to}`;
  const isOffered = accepts("database", type);
  if (!hasOption("database") || isOffered) config.database = type;
  // The option still picks the connection settings, so it names the same software.
  else config.database = optionFor(id) ?? offered();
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
    ...refused,
  };
};

/** One note for every version the app runs in Lando 4 that it did not run in Lando 3. */
export const versionNote = (
  changes: readonly VersionChange[],
): { readonly message: string; readonly remediation: string } => {
  const missing = changes.find(({ notOffered }) => notOffered !== undefined)?.notOffered;
  const needs = changes.flatMap(({ needs }) => needs ?? []);
  return {
    message: `Lando 4 doesn't have every version this app ran in Lando 3, so these change: ${list(
      [...new Set(changes.map(({ text }) => text))],
      "and",
    )}.`,
    remediation: [
      ...new Set(needs),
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
