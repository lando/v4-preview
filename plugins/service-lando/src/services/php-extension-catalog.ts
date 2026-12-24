import { SUPPORTED_PHP_VERSIONS, type SupportedPhpVersion } from "./default-images.ts";
import pins from "./php-extension-pins.json" with { type: "json" };

/**
 * How one extension is compiled. `core` lists the PHP versions whose own source tree carries it;
 * every other version needs a pinned PECL release from `php-extension-pins.json`.
 */
export interface PhpExtensionRecipe {
  readonly core?: ReadonlyArray<SupportedPhpVersion>;
  /** Debian packages with the headers and libraries it links against. Names only: Debian deletes old versions. */
  readonly apt?: ReadonlyArray<string>;
  /** `./configure` arguments, as shell text. */
  readonly configure?: ReadonlyArray<string>;
  /** Directory in the PECL tarball that holds `config.m4`, when it is not the top one. */
  readonly sourceDir?: string;
  /** Extensions it cannot load without. Lando installs them too. */
  readonly requires?: ReadonlyArray<string>;
  /** Extensions it can be compiled against, with the `./configure` argument that turns each one on. */
  readonly integrates?: Readonly<Record<string, string>>;
}

const ALL = SUPPORTED_PHP_VERSIONS;

const RECIPES = {
  amqp: { apt: ["librabbitmq-dev"] },
  apcu: {},
  bz2: { core: ALL, apt: ["libbz2-dev"] },
  calendar: { core: ALL },
  event: { apt: ["libevent-dev", "libssl-dev"], requires: ["sockets"] },
  exif: { core: ALL },
  ffi: { core: ALL, apt: ["libffi-dev"], configure: ["--with-ffi"] },
  ftp: { core: ALL, apt: ["libssl-dev"] },
  gettext: { core: ALL },
  gmp: { core: ALL, apt: ["libgmp-dev"] },
  igbinary: {},
  imagick: { apt: ["libmagickwand-dev"] },
  // PHP 8.4 moved imap out of its source tree.
  imap: {
    core: ["8.1", "8.2", "8.3"],
    apt: ["libc-client2007e-dev", "libkrb5-dev"],
    configure: ["--with-kerberos", "--with-imap-ssl"],
  },
  ldap: {
    core: ALL,
    apt: ["libldap2-dev"],
    configure: ['--with-libdir="lib/$(dpkg-architecture -qDEB_HOST_MULTIARCH)"'],
  },
  mailparse: {},
  memcached: {
    apt: ["libmemcached-dev", "libssl-dev", "zlib1g-dev"],
    integrates: { igbinary: "--enable-memcached-igbinary", msgpack: "--enable-memcached-msgpack" },
  },
  mongodb: { apt: ["libssl-dev"] },
  msgpack: {},
  pcov: {},
  pgsql: { core: ALL, apt: ["libpq-dev"] },
  rdkafka: { apt: ["librdkafka-dev"] },
  redis: {
    integrates: { igbinary: "--enable-redis-igbinary", msgpack: "--enable-redis-msgpack" },
  },
  shmop: { core: ALL },
  snmp: { core: ALL, apt: ["libsnmp-dev"] },
  soap: { core: ALL, apt: ["libxml2-dev"] },
  sockets: { core: ALL },
  ssh2: { apt: ["libssh2-1-dev"] },
  sysvmsg: { core: ALL },
  sysvsem: { core: ALL },
  sysvshm: { core: ALL },
  tidy: { core: ALL, apt: ["libtidy-dev"] },
  uploadprogress: {},
  uuid: { apt: ["uuid-dev"] },
  xsl: { core: ALL, apt: ["libxslt1-dev"] },
  yaml: { apt: ["libyaml-dev"] },
} as const satisfies Readonly<Record<string, PhpExtensionRecipe>>;

export type PhpExtensionName = keyof typeof RECIPES;

export const PHP_EXTENSION_RECIPES: Readonly<Record<PhpExtensionName, PhpExtensionRecipe>> = RECIPES;

export const PHP_EXTENSION_NAMES: ReadonlyArray<PhpExtensionName> = Object.keys(RECIPES)
  .filter((name): name is PhpExtensionName => Object.hasOwn(RECIPES, name))
  .sort();

export const isPhpExtensionName = (name: string): name is PhpExtensionName => Object.hasOwn(RECIPES, name);

/**
 * Extensions Lando's PHP image loads before any `extensions:` are added, by lower-case name: what
 * `php -m` prints for the official image plus Lando's own set. The catalog build check and the live
 * suite compare this table with real images.
 */
const LOADED_ON_EVERY_VERSION = [
  "bcmath",
  "core",
  "ctype",
  "curl",
  "date",
  "dom",
  "fileinfo",
  "filter",
  "gd",
  "hash",
  "iconv",
  "intl",
  "json",
  "libxml",
  "mbstring",
  "mysqli",
  "mysqlnd",
  "opcache",
  "openssl",
  "pcntl",
  "pcre",
  "pdo",
  "pdo_mysql",
  "pdo_pgsql",
  "pdo_sqlite",
  "phar",
  "posix",
  "readline",
  "reflection",
  "session",
  "simplexml",
  "sodium",
  "spl",
  "sqlite3",
  "standard",
  "tokenizer",
  "xml",
  "xmlreader",
  "xmlwriter",
  "zip",
  "zlib",
] as const;

const LOADED_ON_SOME_VERSIONS: Readonly<Record<string, ReadonlyArray<SupportedPhpVersion>>> = {
  ftp: ["8.1"],
  lexbor: ["8.5", "8.6"],
  random: ["8.2", "8.3", "8.4", "8.5", "8.6"],
  uri: ["8.5", "8.6"],
};

export const phpLoadedExtensions = (version: SupportedPhpVersion): ReadonlySet<string> =>
  new Set([
    ...LOADED_ON_EVERY_VERSION,
    ...Object.entries(LOADED_ON_SOME_VERSIONS).flatMap(([name, versions]) =>
      versions.includes(version) ? [name] : [],
    ),
  ]);

export interface PhpExtensionRelease {
  readonly version: string;
  readonly url: string;
  readonly sha256: string;
  readonly php: ReadonlyArray<string>;
}

const RELEASES: Readonly<Record<string, ReadonlyArray<PhpExtensionRelease>>> = pins.extensions;

export type PhpExtensionSource =
  | { readonly kind: "core" }
  | { readonly kind: "pecl"; readonly release: PhpExtensionRelease };

/** Where Lando gets an extension for one PHP version, or `undefined` when nothing builds there. */
export const phpExtensionSource = (
  name: PhpExtensionName,
  version: SupportedPhpVersion,
): PhpExtensionSource | undefined => {
  if (PHP_EXTENSION_RECIPES[name].core?.includes(version) === true) return { kind: "core" };
  const release = RELEASES[name]?.find(({ php }) => php.includes(version));
  return release === undefined ? undefined : { kind: "pecl", release };
};

/** What `extensions:` adds on one PHP version, beyond the extensions its image already loads. */
export const installablePhpExtensions = (version: SupportedPhpVersion): ReadonlyArray<PhpExtensionName> =>
  PHP_EXTENSION_NAMES.filter(
    (name) => !phpLoadedExtensions(version).has(name) && phpExtensionSource(name, version) !== undefined,
  );

/** PHP versions whose service image can have the extension, loaded already or installed by Lando. */
export const phpVersionsWithExtension = (name: string): ReadonlyArray<SupportedPhpVersion> =>
  SUPPORTED_PHP_VERSIONS.filter(
    (version) =>
      phpLoadedExtensions(version).has(name) ||
      (isPhpExtensionName(name) && phpExtensionSource(name, version) !== undefined),
  );
