/** Settle recipe versions and describe the version changes of the whole app. */
import { optionValueMatchesDescriptor } from "@lando/sdk/recipes";
import type { RecipeOptionType, RecipeSnapshot } from "@lando/sdk/schema";
import { CATALOG, closestVersion, resolveCatalogType, typeId } from "./catalog.ts";
import type { Lando3TranslatorPorts } from "./contract.ts";
import { LANDO3_RECIPES } from "./lando3-defaults.ts";
import type { VersionChange } from "./lower-catalog-version.ts";
import { type V4Wire, hasOwnImage } from "./lowering-contract.ts";
import { mapping } from "./recipe-layer-choices.ts";
import { lando3Webroot } from "./unmounted-app.ts";

const RECIPE_DATABASES: ReadonlySet<string> = new Set(["mysql", "mariadb", "postgres", "mongodb"]);

type ServiceFacts = Lando3TranslatorPorts["serviceFacts"];
/** The version changes from services' own types, rather than from recipe options. */
export const serviceVersionChanges = (
  services: V4Wire,
  serviceFacts: ServiceFacts,
  { established, recipe }: { readonly established: V4Wire; readonly recipe: string },
): readonly (VersionChange & { readonly service: string })[] =>
  Object.entries(services).flatMap(([service, value]) => {
    const settings = mapping(value);
    const target = service === "appserver" && recipe === "mean" ? "api" : service;
    if (
      typeof settings.type !== "string" ||
      settings.api === 4 ||
      hasOwnImage(settings) ||
      hasOwnImage(mapping(established[target]), "established")
    )
      return [];
    const resolved = resolveCatalogType(settings.type, serviceFacts);
    if (
      resolved._tag !== "resolved" ||
      resolved.versionChange?.kind !== "changed" ||
      resolved.version === undefined
    )
      return [];
    return [
      {
        service,
        id: resolved.id,
        from: resolved.versionChange.from,
        to: resolved.version,
        setting: `services.${target}.type`,
        phpUpgrade: service === "appserver" ? LANDO3_RECIPES[recipe]?.phpUpgrade : undefined,
      },
    ];
  });

type RecipeVersionKey = "php" | "node" | "database" | "cache";
type RecipeVersionReview = VersionChange & {
  readonly key: RecipeVersionKey;
  readonly kind: "changed" | "narrowed";
};

interface SettledVersions {
  /** Recipe `config` values to use instead of what the app wrote, or `undefined` to leave a key out. */
  readonly config: Readonly<Record<string, string | undefined>>;
  readonly databaseType: string | undefined;
  readonly reviews: readonly RecipeVersionReview[];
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
  const reviews: RecipeVersionReview[] = [];
  const result = { config, reviews, databaseType: undefined };
  if (lando3 === undefined) return result;
  const hasOption = (key: string): boolean => Object.hasOwn(optionTypes, key);
  const accepts = (key: string, value: string): boolean => {
    const type = hasOption(key) ? optionTypes[key] : undefined;
    return type !== undefined && optionValueMatchesDescriptor(type, value);
  };
  // The app's own service or image decides its version, whatever the recipe's config says.
  const decides = (name: string, type: string): boolean => {
    const service = app.services[name];
    return (
      mapping(service).type !== undefined || hasOwnImage({ ...mapping(service), type }) || service === false
    );
  };
  const isUnset = (key: string): boolean => app.isNamed && !Object.hasOwn(app.config, key);

  const { phpUpgrade, phpRefusal } = lando3;
  /** Whether the app names a PHP version Lando 4 has, or brings an image of its own. */
  const keepsPhp = (): boolean => {
    const service = mapping(app.services.appserver);
    if (hasOwnImage(service)) return true;
    const type = service.type ?? `php:${String(app.config.php)}`;
    if (typeof type !== "string" || !type.includes(":")) return false;
    const resolved = resolveCatalogType(type, ports.serviceFacts);
    return resolved._tag === "resolved" && resolved.id === "php" && resolved.versionChange === undefined;
  };
  const refusal = app.isNamed && phpRefusal !== undefined && !keepsPhp() ? phpRefusal : undefined;
  // Nothing is written then, so no other message is about this version.
  const settled = { ...result, ...(refusal === undefined ? {} : { refusal }) };
  if (refusal !== undefined) config.php = String(defaults.php);
  const settleOption = (id: "php" | "node", from: string) =>
    accepts(id, from)
      ? { version: from, kind: "kept" as const }
      : closestVersion(id, from, {
          versions: enumValues(optionTypes[id]),
          ...(typeof defaults[id] === "string" ? { defaultVersion: defaults[id] } : {}),
        });

  for (const key of ["php", "node"] as const) {
    const value = isUnset(key) ? lando3[key] : app.config[key];
    if (
      !hasOption(key) ||
      (key === "php" && refusal !== undefined) ||
      (typeof value !== "number" && (typeof value !== "string" || !/^[\w.-]+$/u.test(value)))
    )
      continue;
    const from = String(value);
    const selected = settleOption(key, from);
    if (selected === undefined) continue;
    config[key] = selected.version;
    const { version: to, kind } = selected;
    if (kind !== "kept" && !decides("appserver", key) && (key !== "node" || !decides("api", key)))
      reviews.push({ key, id: key, kind, from, to, setting: `recipe.options.${key}`, phpUpgrade });
  }
  // Every Lando 3 recipe served the app root unless `config` named a folder.
  if (hasOption("webroot") && isUnset("webroot")) config.webroot = ".";
  if (hasOption("webroot") && typeof app.config.webroot === "string")
    config.webroot = String(lando3Webroot(app.config.webroot));

  if (lando3.bare?.redis !== undefined && typeof app.config.cache === "string") {
    const [id, version] = app.config.cache.split(":");
    const facts = ports.serviceFacts.redis;
    if (id === "redis" && facts !== undefined) {
      const from = version ?? lando3.bare.redis;
      const selected = closestVersion(id, from, facts);
      if (selected !== undefined) {
        config.cache = `${id}:${selected.version}`;
        const { version: to, kind } = selected;
        if (kind !== "kept" && !decides("cache", id))
          reviews.push({ key: "cache", id, kind, from, to, setting: "services.cache.type" });
      }
    }
  }

  const offeredVersions = (id: string) =>
    enumValues(optionTypes.database)
      .filter((value) => value.startsWith(`${id}:`))
      .map((value) => value.slice(id.length + 1));
  const selectDatabase = (requested: unknown, own: boolean) => {
    const id = typeId(requested);
    const facts = ports.serviceFacts[id];
    if (typeof requested !== "string" || !RECIPE_DATABASES.has(id) || facts === undefined) return;
    const colon = requested.indexOf(":");
    const from =
      (colon === -1 ? undefined : requested.slice(colon + 1)) ??
      (own ? undefined : lando3.bare?.[id]) ??
      CATALOG[id]?.lando3Default;
    if (from === undefined || !/^[\w.-]+$/u.test(from)) return;
    const stock = closestVersion(id, from, facts);
    const offered = offeredVersions(id);
    const selected =
      stock?.kind === "changed" && !own && offered.length > 0
        ? closestVersion(id, from, { ...facts, versions: offered })
        : stock;
    if (selected !== undefined) return { id, from, ...selected, type: `${id}:${selected.version}` };
  };
  // The recipe's option writes connection settings, so it follows the database the service runs.
  const own = mapping(app.services.database).type;
  const requested = own ?? (isUnset("database") ? lando3.database : app.config.database);
  const selected = selectDatabase(requested, own !== undefined);
  /** For a database the recipe doesn't offer: the one Lando 3's recipe had. */
  const fallbackOption = (): string | undefined => {
    const id = typeId(requested);
    const first = offeredVersions(id)[0];
    const fallback =
      app.optionBelow ?? (app.isNamed ? selectDatabase(lando3.database, false)?.type : undefined);
    return first !== undefined
      ? `${id}:${first}`
      : fallback !== undefined && accepts("database", fallback)
        ? fallback
        : undefined;
  };
  if (selected === undefined) {
    if (own !== undefined) config.database = fallbackOption();
    return settled;
  }
  const { id, from, type, version: to, kind } = selected;
  const isOffered = accepts("database", type);
  const hasDatabaseOption = hasOption("database");
  const hasImage = hasOwnImage({ ...mapping(app.services.database), type: own ?? id });
  const isServiceSetting = !isOffered || (app.databaseBelow !== undefined && app.databaseBelow !== type);
  config.database = !hasDatabaseOption || isOffered ? type : fallbackOption();
  if (kind !== "kept" && !decides("database", id))
    reviews.push({
      key: "database",
      id,
      kind,
      from,
      to,
      setting: isServiceSetting ? "services.database.type" : "recipe.options.database",
      notOffered: hasDatabaseOption && !isOffered,
    });
  return {
    ...settled,
    databaseType: hasImage ? id : hasDatabaseOption && isServiceSetting ? type : undefined,
  };
};
