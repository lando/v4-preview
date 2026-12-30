// Workflow codegen reads these before the SDK is built.
export const ELASTICSEARCH_DEFAULT_IMAGE = "docker.elastic.co/elasticsearch/elasticsearch:8.19.25";
export const NGINX_DEFAULT_IMAGE = "nginx:1.30-alpine";

export const PHP_VIA_MODES = ["apache", "fpm", "cli"] as const;
export type PhpVia = (typeof PHP_VIA_MODES)[number];
export const SUPPORTED_PHP_VERSIONS = ["8.1", "8.2", "8.3", "8.4", "8.5", "8.6"] as const;
export type SupportedPhpVersion = (typeof SUPPORTED_PHP_VERSIONS)[number];
export const DEFAULT_PHP_VERSION: SupportedPhpVersion = "8.5";
// Last day of upstream security support, inclusive (UTC).
// https://www.php.net/eol.php and https://www.php.net/supported-versions.php
export const PHP_SECURITY_SUPPORT_THROUGH = {
  "8.1": "2025-12-31",
  "8.2": "2026-12-31",
  "8.3": "2027-12-31",
  "8.4": "2028-12-31",
  "8.5": "2029-12-31",
  "8.6": "2030-12-31",
} satisfies Record<SupportedPhpVersion, string>;

const PHP_DEBIAN_SUITES = ["bookworm", "bullseye", "trixie"] as const;
export type PhpDebianSuite = (typeof PHP_DEBIAN_SUITES)[number];

export const isPhpDebianSuite = (value: string): value is PhpDebianSuite =>
  (PHP_DEBIAN_SUITES as ReadonlyArray<string>).includes(value);

/**
 * Debian suite of each catalog PHP version's stock image. Flip one entry to
 * retarget that version's image, installers, and generated Dockerfiles.
 */
export const PHP_STOCK_DEBIAN_SUITE = {
  "8.1": "bookworm",
  "8.2": "bookworm",
  "8.3": "bookworm",
  "8.4": "bookworm",
  "8.5": "bookworm",
  "8.6": "bookworm",
} as const satisfies Record<SupportedPhpVersion, PhpDebianSuite>;

export const phpStockDebianSuite = (version: string): PhpDebianSuite =>
  Object.hasOwn(PHP_STOCK_DEBIAN_SUITE, version)
    ? PHP_STOCK_DEBIAN_SUITE[version as SupportedPhpVersion]
    : "bookworm";

export const phpImageFor = (
  version: string,
  via: PhpVia,
  suite: PhpDebianSuite = phpStockDebianSuite(version),
): string => `php:${version}-${via}-${suite}`;

export const VARNISH_IMAGES = {
  "6": "varnish:6",
  "7": "varnish:7",
} as const;
