import type { Lando3ServiceFacts, Lando3TranslatorPorts } from "./contract.ts";

/** A slot of a Lando 4 service's `configFiles`. */
export type ConfigFileSlot = "server" | "dir" | "php";

export interface CatalogEntry {
  readonly configKeys?: Readonly<Record<string, ConfigFileSlot | "drop">>;
  readonly configMounts?: Readonly<Record<string, string>>;
  /** The version the Lando 3 plugin used when the Landofile named none. */
  readonly lando3Default?: string;
  /** Runs the app's own server, which Lando 3 reached on port 80 when the file named none. */
  readonly isServer?: true;
  /** Served its pages on port 80 in Lando 3 and on another port in Lando 4. */
  readonly movedFromPort80?: true;
  /** The server answers HTTP on its listener, which the Lando 4 type declares as plain TCP. */
  readonly speaksHttp?: true;
}

export const CATALOG: Readonly<Record<string, CatalogEntry>> = {
  php: { configKeys: { php: "php" }, lando3Default: "7.4" },
  node: { lando3Default: "14", isServer: true },
  mysql: { configKeys: { database: "server" }, lando3Default: "5.7" },
  mariadb: { configKeys: { database: "server" }, lando3Default: "10.3" },
  postgres: { configKeys: { database: "server" }, lando3Default: "10" },
  mongodb: { configKeys: { database: "server" }, lando3Default: "4.2" },
  redis: { configKeys: { server: "drop" }, lando3Default: "7.4" },
  solr: { configKeys: { dir: "dir" }, lando3Default: "7" },
  elasticsearch: { configKeys: { server: "drop" }, lando3Default: "6", speaksHttp: true },
  opensearch: {},
  meilisearch: {},
  phpmyadmin: { configMounts: { config: "/etc/phpmyadmin/config.user.inc.php" }, lando3Default: "5.1" },
  varnish: { configKeys: { vcl: "drop" }, lando3Default: "6.0" },
  tomcat: { lando3Default: "8", movedFromPort80: true },
  python: { lando3Default: "3.7", isServer: true },
  ruby: { lando3Default: "2.7", isServer: true },
  go: { lando3Default: "1.26", isServer: true },
  dotnet: { lando3Default: "2.1", isServer: true },
  mssql: { lando3Default: "2017-latest" },
  rabbitmq: {},
  apache: { lando3Default: "2.4" },
  nginx: { lando3Default: "1.29", configKeys: { params: "drop" } },
  compose: {},
  lando: {},
  memcached: { lando3Default: "1" },
  mailpit: { lando3Default: "1.31", movedFromPort80: true },
  minio: {},
  localstack: {},
  valkey: {},
  static: {},
};

/** The types whose server Lando 3 left on its own port, whatever `port` said, and Lando 4 can't move. */
export const FIXED_PORT: ReadonlySet<string> = new Set(["elasticsearch", "solr"]);

/** The types that serve the files in `webroot`. */
export const SERVES_FILES: ReadonlySet<string> = new Set(["php", "apache", "nginx", "tomcat", "static"]);

/** The `creds` members each Lando 3 type read. */
export const LANDO3_CREDS_MEMBERS: Readonly<Record<string, readonly string[]>> = {
  mysql: ["user", "password", "database"],
  mariadb: ["user", "password", "database"],
  // Lando 3 overwrote the other two.
  postgres: ["database"],
  // Lando 3 read none of these, but Lando 4 needs a login, so the one the app names is the best to use.
  mongodb: ["user", "password", "database"],
  mssql: ["password"],
};

export const LEGACY_TYPE_ALIASES: Readonly<Record<string, string>> = { mongo: "mongodb", mailhog: "mailpit" };

/**
 * Portable Lando 3 recipes ship `<recipe>-<type>` builders (`lamp-php`, `drupal-mysql`)
 * that extend the plain catalog type with a bundled plugin version; hosting-platform
 * recipe builders add platform behavior and stay unknown.
 */
const RECIPE_TYPE_PREFIX = /^(?:lamp|lemp|drupal|wordpress|laravel|symfony|backdrop|joomla|mean)-(.+)$/;

/** MailHog is Mailpit in Lando 4, whatever its version. */
export const isMailHog = (type: unknown): boolean =>
  typeof type === "string" && /^mailhog(?::|$)/u.test(type);

export const catalogTypeId = (legacyId: string): string => {
  const base = RECIPE_TYPE_PREFIX.exec(legacyId)?.[1] ?? legacyId;
  return (Object.hasOwn(LEGACY_TYPE_ALIASES, base) ? LEGACY_TYPE_ALIASES[base] : undefined) ?? base;
};

/** The catalog name of a service's type, without its version. */
export const typeId = (type: unknown): string =>
  typeof type === "string" ? catalogTypeId(type.split(":")[0] ?? type) : "";

/** Of the legacy catalog builders, only PHP read `image` outside `overrides`. */
export const readsLegacyTopLevelImage = (type: unknown): boolean => {
  const id = typeId(type);
  return id === "php" || id === "compose" || id === "lando" || !Object.hasOwn(CATALOG, id);
};

/** Whether a service of the type reads this slot of `configFiles`. */
export const readsConfigFile = (id: string, slot: string): boolean =>
  Object.hasOwn(CATALOG, id) &&
  Object.values(CATALOG[id]?.configKeys ?? {}).some((target) => target === slot);

/** Whether the type runs the app's own server, which Lando 3 reached on port 80. */
export const isServer = (type: unknown): boolean => {
  const id = typeId(type);
  return Object.hasOwn(CATALOG, id) && CATALOG[id]?.isServer === true;
};

const isWeb = (type: unknown): boolean => isServer(type) || ["php", "apache", "nginx"].includes(typeId(type));

/**
 * Whether the port of a service that gets another type came with the one it had: the port Lando 3 or Lando 4
 * reached its pages on. The app's own server keeps it.
 */
export const leavesPort = (
  { port, type }: Readonly<Record<string, unknown>>,
  next: unknown,
  listenerPort: number | undefined,
): boolean =>
  (port !== undefined && FIXED_PORT.has(typeId(next))) ||
  ((port === 80 || (port !== undefined && port === listenerPort)) &&
    isWeb(type) &&
    !isServer(next) &&
    typeId(next) !== "compose");

/** Whether Lando 3 shipped the type, so what it did with a setting is known. */
export const isLando3Builder = (type: string): boolean => {
  const id = catalogTypeId(type.split(":")[0] ?? type);
  return (
    ["compose", "lando"].includes(id) ||
    (Object.hasOwn(CATALOG, id) && CATALOG[id]?.lando3Default !== undefined)
  );
};

export type CatalogResolution =
  | {
      readonly _tag: "resolved";
      readonly id: string;
      readonly version?: string;
      readonly v4Type: string;
      readonly renamedFrom?: string;
      readonly versionChange?: {
        readonly from: string;
        readonly kind: "changed" | "narrowed" | "pinned" | "removed";
      };
    }
  | { readonly _tag: "unknown-type"; readonly id: string };

/** The types Lando 4 needs a version for, also beside an image that decides it. */
export const VERSION_REQUIRED: ReadonlySet<string> = new Set(["php", "node", "go", "python", "ruby"]);

const numericPrefix = (version: string): string | undefined => /^\d+(?:\.\d+)*/u.exec(version)?.[0];
const compareVersions = (left: string, right: string): number =>
  left.localeCompare(right, "en", { numeric: true });

/** Keep a shipped version or release line, else pick the next shipped number up (capped at newest). */
export const closestVersion = (
  id: string,
  requested: string,
  { defaultVersion, versions }: Pick<Lando3ServiceFacts, "defaultVersion" | "versions">,
): { readonly version: string; readonly kind: "kept" | "narrowed" | "changed" } | undefined => {
  if (versions.includes(requested)) return { version: requested, kind: "kept" };
  const line = versions
    .filter((version) => requested.startsWith(`${version}.`) && numericPrefix(requested) === requested)
    .toSorted((left, right) => right.length - left.length)[0];
  if (line !== undefined) return { version: line, kind: "narrowed" };

  // Lando 3's MySQL 8 alias used the same 8.4 image as mysql:8.4.
  const number = numericPrefix(id === "mysql" && requested === "8" ? "8.4" : requested);
  const numeric = versions
    .flatMap((version) => {
      const prefix = numericPrefix(version);
      return prefix === undefined ? [] : [{ version, prefix }];
    })
    .sort((left, right) => compareVersions(left.prefix, right.prefix));
  const nearest =
    number === undefined
      ? undefined
      : (numeric.find(({ prefix }) => compareVersions(prefix, number) >= 0) ?? numeric.at(-1))?.version;
  const version =
    nearest ??
    (defaultVersion !== undefined && versions.includes(defaultVersion) ? defaultVersion : undefined) ??
    (versions.includes("lts") ? "lts" : undefined) ??
    numeric.at(-1)?.version ??
    versions[0];
  return version === undefined ? undefined : { version, kind: "changed" };
};

export const resolveCatalogType = (
  legacyType: string,
  serviceFacts: Lando3TranslatorPorts["serviceFacts"],
  source: "legacy" | "established" = "legacy",
  /** An image the file names decides the version. */
  hasImage = false,
): CatalogResolution => {
  const separator = legacyType.indexOf(":");
  const legacyId = separator === -1 ? legacyType : legacyType.slice(0, separator);
  const id = catalogTypeId(legacyId);
  const entry = Object.hasOwn(CATALOG, id) && Object.hasOwn(serviceFacts, id) ? serviceFacts[id] : undefined;
  if (entry === undefined) return { _tag: "unknown-type", id };
  if (isMailHog(legacyType))
    return source === "legacy"
      ? { _tag: "resolved", id, v4Type: id, renamedFrom: legacyId }
      : { _tag: "resolved", id, v4Type: legacyType };
  const authored = separator === -1 ? undefined : legacyType.slice(separator + 1);
  if (source === "established")
    return {
      _tag: "resolved",
      id,
      v4Type: legacyType,
      ...(authored === undefined ? {} : { version: authored }),
    };
  const requested = authored ?? (hasImage ? undefined : CATALOG[id]?.lando3Default);
  const selected =
    requested === undefined && !(hasImage && VERSION_REQUIRED.has(id))
      ? undefined
      : closestVersion(id, requested ?? "", entry);
  const version =
    hasImage && !VERSION_REQUIRED.has(id) && selected?.kind !== "kept" ? undefined : selected?.version;
  const kind =
    selected === undefined
      ? authored === undefined
        ? undefined
        : "removed"
      : selected.kind === "kept"
        ? authored === undefined
          ? "pinned"
          : undefined
        : selected.kind;
  return {
    _tag: "resolved",
    id,
    ...(version === undefined ? {} : { version }),
    v4Type: version === undefined ? id : `${id}:${version}`,
    ...(id === legacyId ? {} : { renamedFrom: legacyId }),
    ...(hasImage || requested === undefined || kind === undefined
      ? {}
      : { versionChange: { from: requested, kind } }),
  };
};
