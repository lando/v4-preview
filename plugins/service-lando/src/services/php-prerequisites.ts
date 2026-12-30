import type { ServiceBuildStepIntent } from "@lando/sdk/services";
import { Predicate } from "effect";
import { ServiceConfigIssue } from "./_feature-helpers.ts";
import { type PhpDebianSuite, type SupportedPhpVersion, phpStockDebianSuite } from "./default-images.ts";
import {
  PHP_COMPOSER_CACHE_TARGET,
  PHP_COMPOSER_LAUNCHER,
  PHP_COMPOSER_PHAR,
  phpComposerLauncherSource,
} from "./php-composer-cache.ts";
import { phpPinnedFileAcquisition } from "./php-file-acquisition.ts";

export const PHP_COMPOSER_RELEASES = {
  "2.7.7": {
    version: "2.7.7",
    sha256: "aab940cd53d285a54c50465820a2080fcb7182a4ba1e5f795abfb10414a4b4be",
    url: "https://getcomposer.org/download/2.7.7/composer.phar",
  },
  "2.10.2": {
    version: "2.10.2",
    sha256: "5ee7125f8a30a34d246cefdc0bc85b8a783b28f2aec968994118512350d28027",
    url: "https://getcomposer.org/download/2.10.2/composer.phar",
  },
} as const;

export const PHP_COMPOSER_MAJORS = {
  "2": "2.10.2",
} as const;

export type PhpComposerRelease = (typeof PHP_COMPOSER_RELEASES)[keyof typeof PHP_COMPOSER_RELEASES];
export type PhpComposerExactVersion = keyof typeof PHP_COMPOSER_RELEASES;
export type PhpComposerMajor = keyof typeof PHP_COMPOSER_MAJORS;

export const PHP_COMPOSER: PhpComposerRelease = PHP_COMPOSER_RELEASES["2.10.2"];

const phpAptPackages = (suite: PhpDebianSuite): ReadonlyArray<string> => [
  suite === "trixie" ? "libfreetype-dev" : "libfreetype6-dev",
  "libicu-dev",
  "libjpeg62-turbo-dev",
  "libpng-dev",
  "libpq-dev",
  "libzip-dev",
  "unzip",
];

export const PHP_COMMON_EXTENSIONS = [
  "bcmath",
  "gd",
  "intl",
  "mbstring",
  "mysqli",
  "opcache",
  "pcntl",
  "pdo_mysql",
  "pdo_pgsql",
  "pdo_sqlite",
  "zip",
] as const;

const PHP_EXTENSIONS_TO_BUILD = [
  "bcmath",
  "gd",
  "intl",
  "mysqli",
  "pcntl",
  "pdo_mysql",
  "pdo_pgsql",
  "zip",
] as const;
const PHP_APT_MANIFEST_PATH = "/usr/local/share/lando/php-apt-manifest.txt";

/** Versions whose official images are compiled without mbstring; PHP 8.5 and older carry it. */
const VERSIONS_WITHOUT_MBSTRING: ReadonlyArray<SupportedPhpVersion> = ["8.6"];

/** Debian packages and extensions Lando adds to the official image of one PHP version. */
const prerequisitesFor = (version: SupportedPhpVersion, suite: PhpDebianSuite) =>
  VERSIONS_WITHOUT_MBSTRING.includes(version)
    ? {
        aptPackages: [...phpAptPackages(suite), "libonig-dev"].sort(),
        build: [...PHP_EXTENSIONS_TO_BUILD, "mbstring"],
      }
    : { aptPackages: phpAptPackages(suite), build: PHP_EXTENSIONS_TO_BUILD };

/**
 * Builds every extension at once from one shared source tree. `docker-php-ext-install` deletes that
 * tree when its marker file is present, so the marker goes first and the tree goes last. A failure
 * waits for every build, then ends the output with what failed, because Lando shows the last lines.
 */
const buildExtensionsCommand = (extensions: ReadonlyArray<string>): string =>
  [
    "docker-php-source extract",
    "docker-php-ext-configure gd --with-freetype --with-jpeg",
    "rm -f /usr/src/php/.docker-delete-me",
    'logs="$(mktemp -d)"',
    "builds=",
    `for ext in ${extensions.join(" ")}; do docker-php-ext-install -j"$(nproc)" "$ext" > "$logs/$ext" 2>&1 & builds="$builds $ext:$!"; done`,
    "failed=",
    'for build in $builds; do wait "${build#*:}" || failed="$failed ${build%%:*}"; done',
    'if [ -n "$failed" ]; then set +x; for ext in $failed; do cat "$logs/$ext" >&2; echo "Lando could not build the PHP extension $ext. The output above shows why." >&2; done; exit 1; fi',
    'rm -rf "$logs"',
    "docker-php-source delete",
  ].join(" && ");

export const phpPrerequisitesCommand = (
  version: SupportedPhpVersion,
  suite: PhpDebianSuite = phpStockDebianSuite(version),
): string => {
  const { aptPackages, build } = prerequisitesFor(version, suite);
  return [
    "set -eux",
    "apt-get -o Acquire::Retries=3 -o APT::Update::Error-Mode=any update",
    `apt-get -o Acquire::Retries=3 install -y --no-install-recommends ${aptPackages.join(" ")}`,
    buildExtensionsCommand(build),
    `mkdir -p ${PHP_APT_MANIFEST_PATH.slice(0, PHP_APT_MANIFEST_PATH.lastIndexOf("/"))}`,
    `dpkg-query -W -f='\${Package}=\${Version}\\n' | LC_ALL=C sort > ${PHP_APT_MANIFEST_PATH}`,
    "rm -rf /var/lib/apt/lists/*",
  ].join(" && ");
};

const isComposerMajor = (value: string): value is PhpComposerMajor =>
  Object.hasOwn(PHP_COMPOSER_MAJORS, value);

const isComposerExact = (value: string): value is PhpComposerExactVersion =>
  Object.hasOwn(PHP_COMPOSER_RELEASES, value);

const composerRemediation = `Set ${Object.keys(PHP_COMPOSER_MAJORS)
  .map((major) => `composer: "${major}"`)
  .join(", ")}, ${Object.keys(PHP_COMPOSER_RELEASES)
  .map((version) => `composer: "${version}"`)
  .join(
    ", ",
  )}, composer: false, or the object form composer: { version: "2", packages: { "vendor/tool": "^1.0" } }.`;

export const phpComposerCommand = (version: SupportedPhpVersion): ReadonlyArray<string> => [
  "sh",
  "-ec",
  `printf "%s" "$1" > "$2"; chmod 0755 "$2"; COMPOSER_ALLOW_SUPERUSER=1 "$2" --version`,
  "install-composer",
  phpComposerLauncherSource(version, PHP_COMPOSER_CACHE_TARGET, PHP_COMPOSER_PHAR),
  PHP_COMPOSER_LAUNCHER,
];

export const PHP_PREREQUISITES_STEP_ID = "service-lando.php:prerequisites" as const;

export const PHP_COMPOSER_STEP_ID = "service-lando.php:composer" as const;

export const phpPrerequisitesBuildKeyInputs = (
  version: SupportedPhpVersion,
  suite: PhpDebianSuite = phpStockDebianSuite(version),
) => ({
  aptPackages: prerequisitesFor(version, suite).aptPackages,
  extensions: PHP_COMMON_EXTENSIONS,
});

/**
 * The Composer version a service requested, independent of spelling: the
 * object form carries it on `version`, the legacy form is the value itself.
 */
const phpComposerRequestedVersion = (value: unknown): unknown => {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return (value as { readonly version?: unknown }).version;
  }
  return value;
};

export const resolvePhpComposer = (value: unknown): PhpComposerRelease | false => {
  const requested = phpComposerRequestedVersion(value);
  const path = Predicate.isObject(value) ? ["composer", "version"] : ["composer"];
  if (requested === undefined) return PHP_COMPOSER;
  if (requested === false) return false;
  if (typeof requested !== "string" || requested.length === 0) {
    throw new ServiceConfigIssue(
      path,
      `Unsupported Composer version ${JSON.stringify(requested)}.`,
      composerRemediation,
    );
  }
  if (isComposerMajor(requested)) {
    return PHP_COMPOSER_RELEASES[PHP_COMPOSER_MAJORS[requested]];
  }
  if (isComposerExact(requested)) {
    return PHP_COMPOSER_RELEASES[requested];
  }
  throw new ServiceConfigIssue(path, `Unsupported Composer version "${requested}".`, composerRemediation);
};

const composerVersionWorksOnPhp = (version: string, phpVersion: string | undefined): boolean => {
  if (version !== "2.7.7" || phpVersion === undefined) return true;
  const [, major, minor] = /^(\d+)\.(\d+)$/.exec(phpVersion) ?? [];
  return (
    major === undefined ||
    minor === undefined ||
    Number(major) < 8 ||
    (Number(major) === 8 && Number(minor) < 5)
  );
};

export const phpComposerFacts = {
  majors: PHP_COMPOSER_MAJORS,
  defaultVersion: PHP_COMPOSER.version,
  exactVersionsFor: (phpVersion: string | undefined): readonly string[] =>
    Object.keys(PHP_COMPOSER_RELEASES).filter((version) => composerVersionWorksOnPhp(version, phpVersion)),
} as const;

export const assertPhpComposerCompatible = (phpVersion: string, composerValue: unknown): void => {
  const requested = phpComposerRequestedVersion(composerValue);
  if (typeof requested !== "string") return;
  const version = isComposerMajor(requested) ? PHP_COMPOSER_MAJORS[requested] : requested;
  if (!composerVersionWorksOnPhp(version, phpVersion)) {
    throw new ServiceConfigIssue(
      Predicate.isObject(composerValue) ? ["composer", "version"] : ["composer"],
      `Composer "${version}" cannot run on PHP ${phpVersion}.`,
      'Set composer: "2" (2.10.2) or a newer exact pin.',
    );
  }
};

export const phpPrerequisiteBuildSteps = (
  version: SupportedPhpVersion,
  composer: unknown = undefined,
  suite: PhpDebianSuite = phpStockDebianSuite(version),
): ReadonlyArray<ServiceBuildStepIntent> => {
  const prerequisites: ServiceBuildStepIntent = {
    id: PHP_PREREQUISITES_STEP_ID,
    phase: "build",
    command: phpPrerequisitesCommand(version, suite),
    user: "root",
    buildKeyInputs: phpPrerequisitesBuildKeyInputs(version, suite),
  };
  const release = resolvePhpComposer(composer);
  if (release === false) return [prerequisites];
  return [
    prerequisites,
    {
      id: PHP_COMPOSER_STEP_ID,
      phase: "build",
      command: phpComposerCommand(version),
      user: "root",
      buildKeyInputs: { composer: { version: release.version, sha256: release.sha256 } },
      acquisitions: [
        phpPinnedFileAcquisition({ tool: "composer", ...release, path: PHP_COMPOSER_PHAR, executable: true }),
      ],
    },
  ];
};
