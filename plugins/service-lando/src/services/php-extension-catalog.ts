import {
  type PhpDebianSuite,
  SUPPORTED_PHP_VERSIONS,
  type SupportedPhpVersion,
  phpStockDebianSuite,
} from "./default-images.ts";
import pins from "./php-extension-pins.json" with { type: "json" };

/**
 * How one extension is compiled. `core` lists the PHP versions whose own source tree carries it;
 * every other version needs a pinned PECL release from `php-extension-pins.json`.
 */
export interface PhpExtensionRecipe {
  readonly core?: ReadonlyArray<SupportedPhpVersion>;
  /** Debian packages with the headers and libraries it links against. Names only: Debian deletes old versions. */
  readonly apt?: ReadonlyArray<string>;
  /** `./configure` arguments, as shell text. The official image's helper refuses one PHP doesn't know. */
  readonly configure?: (version: SupportedPhpVersion) => ReadonlyArray<string>;
  /** Where the PECL release keeps the extension's source, when not at its top level. */
  readonly sourceDir?: string;
  /** A source fix one release needs on some PHP versions. A newer pin leaves it unused. */
  readonly patch?: {
    readonly release: string;
    readonly php: ReadonlyArray<SupportedPhpVersion>;
    /** Shell command run in the unpacked source. */
    readonly command: string;
  };
  /** Extensions it cannot load without. Lando installs them too. */
  readonly requires?: ReadonlyArray<string>;
  /** Extensions it can be compiled against, with the `./configure` argument that turns each one on. */
  readonly integrates?: Readonly<Record<string, string>>;
}

const ALL = SUPPORTED_PHP_VERSIONS;
const BEFORE_8_4: ReadonlyArray<SupportedPhpVersion> = ["8.1", "8.2", "8.3"];

const RECIPES = {
  amqp: { apt: ["librabbitmq-dev"] },
  apcu: {},
  brotli: { integrates: { apcu: "--enable-apcu" } },
  bz2: { core: ALL, apt: ["libbz2-dev"] },
  calendar: { core: ALL },
  event: { apt: ["libevent-dev", "libssl-dev"], requires: ["sockets"] },
  exif: { core: ALL },
  ffi: { core: ALL, apt: ["libffi-dev"], configure: () => ["--with-ffi"] },
  ftp: {
    core: ALL,
    apt: ["libssl-dev"],
    configure: (version) => [BEFORE_8_4.includes(version) ? "--with-openssl-dir" : "--with-ftp-ssl"],
  },
  gettext: { core: ALL },
  gmp: { core: ALL, apt: ["libgmp-dev"] },
  igbinary: {
    // PHP 8.6 made this setting a zend_string. Fixed upstream in igbinary#419, not released yet.
    patch: {
      release: "3.2.17RC1",
      php: ["8.6"],
      command: `sed -i 's/PG(unserialize_callback_func)/(& ? ZSTR_VAL(&) : "")/' src/php7/igbinary.c`,
    },
  },
  imagick: { apt: ["libmagickwand-dev"] },
  // PHP 8.4 moved imap out of its source tree. Trixie dropped libc-client2007e-dev;
  // phpExtensionAptPackages and php-imap-libc-client.ts replace that package there.
  imap: {
    core: BEFORE_8_4,
    apt: ["libc-client2007e-dev", "libkrb5-dev"],
    configure: () => ["--with-kerberos", "--with-imap-ssl"],
  },
  ldap: {
    core: ALL,
    apt: ["libldap2-dev"],
    configure: () => ['--with-libdir="lib/$(dpkg-architecture -qDEB_HOST_MULTIARCH)"'],
  },
  mailparse: {},
  memcached: {
    // libmemcached's pkg-config file asks for libcrypto, but its Debian package does not depend on it.
    apt: ["libmemcached-dev", "libssl-dev", "zlib1g-dev"],
    integrates: { igbinary: "--enable-memcached-igbinary", msgpack: "--enable-memcached-msgpack" },
    // PHP 8.6 passes session handlers a zend_string. Fixed upstream in php-memcached#580, not released yet.
    patch: {
      release: "3.4.0",
      php: ["8.6"],
      command: "sed -i 's/\\([( ]\\)save_path\\([,)]\\)/\\1ZSTR_VAL(save_path)\\2/' php_memcached_session.c",
    },
  },
  // It uses SASL and zstd whenever their headers are there, so another extension's packages must not decide.
  mongodb: { apt: ["libsasl2-dev", "libssl-dev", "libzstd-dev"] },
  msgpack: {},
  pcov: {},
  pgsql: { core: ALL, apt: ["libpq-dev"] },
  rdkafka: {
    apt: ["librdkafka-dev"],
    // PHP 8.6 removed this macro and says to write what it stood for.
    patch: {
      release: "6.0.5",
      php: ["8.6"],
      command: "sed -i 's/EMPTY_SWITCH_DEFAULT_CASE();/default: ZEND_UNREACHABLE();/' rdkafka.c",
    },
  },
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
  xhprof: { sourceDir: "extension" },
  xsl: { core: ALL, apt: ["libxslt1-dev"] },
  yaml: { apt: ["libyaml-dev"] },
} as const satisfies Readonly<Record<string, PhpExtensionRecipe>>;

export type PhpExtensionName = keyof typeof RECIPES;

export const PHP_EXTENSION_RECIPES: Readonly<Record<PhpExtensionName, PhpExtensionRecipe>> = RECIPES;

export const isPhpExtensionName = (name: string): name is PhpExtensionName => Object.hasOwn(RECIPES, name);

/** Debian packages one extension needs on `suite`. Trixie no longer ships libc-client2007e-dev. */
export const phpExtensionAptPackages = (
  name: PhpExtensionName,
  suite: PhpDebianSuite,
): ReadonlyArray<string> => {
  if (name === "imap" && suite === "trixie") return ["libkrb5-dev", "libpam0g-dev", "libssl-dev"];
  return PHP_EXTENSION_RECIPES[name].apt ?? [];
};

export const PHP_EXTENSION_NAMES: ReadonlyArray<PhpExtensionName> = Object.keys(RECIPES)
  .filter(isPhpExtensionName)
  .sort();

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

/**
 * Why this catalog extension cannot be built on `suite`, or `undefined` when it can.
 * GCC 14 on trixie still rejects PECL igbinary 3.2.17RC1 on PHP 8.6. The same pin
 * still builds on bookworm (GCC 12).
 */
const PHP_EXTENSION_UNAVAILABLE_ON_TRIXIE: Partial<
  Record<SupportedPhpVersion, Partial<Record<PhpExtensionName, string>>>
> = {
  "8.6": {
    igbinary:
      "PECL igbinary 3.2.17RC1 does not compile under GCC 14 on Debian trixie with PHP 8.6. No newer PECL release.",
  },
};

export const phpExtensionUnavailableOnDebian = (
  name: PhpExtensionName,
  version: SupportedPhpVersion,
  suite: PhpDebianSuite,
): string | undefined => {
  if (suite !== "trixie") return undefined;
  return PHP_EXTENSION_UNAVAILABLE_ON_TRIXIE[version]?.[name];
};

/** What `extensions:` adds on one PHP version, beyond the extensions its image already loads. */
export const installablePhpExtensions = (
  version: SupportedPhpVersion,
  suite: PhpDebianSuite = phpStockDebianSuite(version),
): ReadonlyArray<PhpExtensionName> =>
  PHP_EXTENSION_NAMES.filter(
    (name) =>
      !phpLoadedExtensions(version).has(name) &&
      phpExtensionSource(name, version) !== undefined &&
      phpExtensionUnavailableOnDebian(name, version, suite) === undefined,
  );

/** PHP versions whose service image can have the extension, loaded already or installed by Lando. */
export const phpVersionsWithExtension = (name: string): ReadonlyArray<SupportedPhpVersion> =>
  SUPPORTED_PHP_VERSIONS.filter(
    (version) =>
      phpLoadedExtensions(version).has(name) ||
      (isPhpExtensionName(name) && phpExtensionSource(name, version) !== undefined),
  );
