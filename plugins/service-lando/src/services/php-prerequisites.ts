import type { ServiceBuildStepIntent } from "@lando/sdk/services";
import { Predicate } from "effect";
import { ServiceConfigIssue } from "./_feature-helpers.ts";
import {
  PHP_COMPOSER_LAUNCHER,
  PHP_COMPOSER_LAUNCHER_SOURCE,
  PHP_COMPOSER_PHAR,
} from "./php-composer-cache.ts";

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

export const PHP_APT_PACKAGE_PINS = {
  unzip: "6.0-28+deb12u1",
  "libfreetype6-dev": "2.12.1+dfsg-5+deb12u4",
  "libicu-dev": "72.1-3+deb12u1",
  "libjpeg62-turbo-dev": "1:2.1.5-2",
  "libpng-dev": "1.6.39-2+deb12u6",
  "libpq-dev": "15.20-0+deb12u1",
  "libzip-dev": "1.7.3-1+b1",
} as const;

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

const aptPackageArguments = Object.entries(PHP_APT_PACKAGE_PINS).map(
  ([name, version]) => `${name}=${version}`,
);

// Exact direct-package pins and the resolved dpkg manifest bound cold builds within Debian's
// retention window. The upstream php image and transitive apt closure remain mutable.
export const PHP_PREREQUISITES_COMMAND = [
  "set -eux",
  "apt-get update",
  `apt-get install -y --no-install-recommends ${aptPackageArguments.join(" ")}`,
  "docker-php-ext-configure gd --with-freetype --with-jpeg",
  `docker-php-ext-install -j"$(nproc)" ${PHP_EXTENSIONS_TO_BUILD.join(" ")}`,
  `mkdir -p ${PHP_APT_MANIFEST_PATH.slice(0, PHP_APT_MANIFEST_PATH.lastIndexOf("/"))}`,
  `dpkg-query -W -f='\${Package}=\${Version}\\n' | LC_ALL=C sort > ${PHP_APT_MANIFEST_PATH}`,
  "rm -rf /var/lib/apt/lists/*",
].join(" && ");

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

// Download and verify the pinned phar, install it with the launcher in front of
// it, then prove the launcher runs Composer.
const COMPOSER_INSTALL = [
  "[, $url, $sha256, $phar, $launcher, $source] = $argv;",
  '$download = "/tmp/composer.phar";',
  "if (copy($url, $download) !== true) { exit(1); }",
  '$actual = hash_file("sha256", $download);',
  'if ($actual === false || !hash_equals($sha256, $actual)) { fwrite(STDERR, "Composer checksum mismatch\\n"); exit(1); }',
  "if (!is_dir(dirname($phar)) && !mkdir(dirname($phar), 0755, true)) { exit(1); }",
  "if (!copy($download, $phar) || !unlink($download) || !chmod($phar, 0644)) { exit(1); }",
  "if (file_put_contents($launcher, $source) === false || !chmod($launcher, 0755)) { exit(1); }",
  'putenv("COMPOSER_ALLOW_SUPERUSER=1");',
  'passthru(escapeshellarg($launcher) . " --no-interaction --version", $status);',
  "exit($status);",
].join(" ");

export const composerCommandFor = (release: PhpComposerRelease): ReadonlyArray<string> => [
  "/usr/local/bin/php",
  "-r",
  COMPOSER_INSTALL,
  release.url,
  release.sha256,
  PHP_COMPOSER_PHAR,
  PHP_COMPOSER_LAUNCHER,
  PHP_COMPOSER_LAUNCHER_SOURCE,
];

export const PHP_COMPOSER_COMMAND = composerCommandFor(PHP_COMPOSER);

export const PHP_PREREQUISITES_STEP_ID = "service-lando.php:prerequisites" as const;

export const PHP_COMPOSER_STEP_ID = "service-lando.php:composer" as const;

export const phpPrerequisitesBuildKeyInputs = () => ({
  aptPackages: PHP_APT_PACKAGE_PINS,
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

export const assertPhpComposerCompatible = (phpVersion: string, composerValue: unknown): void => {
  const match = /^(\d+)\.(\d+)$/.exec(phpVersion);
  if (match === null) return;
  if (phpComposerRequestedVersion(composerValue) !== "2.7.7") return;
  const majorText = match[1];
  const minorText = match[2];
  if (majorText === undefined || minorText === undefined) return;
  const major = Number(majorText);
  const minor = Number(minorText);
  if (major > 8 || (major === 8 && minor >= 5)) {
    throw new ServiceConfigIssue(
      Predicate.isObject(composerValue) ? ["composer", "version"] : ["composer"],
      `Composer "2.7.7" cannot run on PHP ${phpVersion}.`,
      'Set composer: "2" (2.10.2) or a newer exact pin.',
    );
  }
};

export const phpPrerequisiteBuildSteps = (
  composer: unknown = undefined,
): ReadonlyArray<ServiceBuildStepIntent> => {
  const prerequisites: ServiceBuildStepIntent = {
    id: PHP_PREREQUISITES_STEP_ID,
    phase: "build",
    command: PHP_PREREQUISITES_COMMAND,
    user: "root",
    buildKeyInputs: phpPrerequisitesBuildKeyInputs(),
  };
  const release = resolvePhpComposer(composer);
  if (release === false) return [prerequisites];
  return [
    prerequisites,
    {
      id: PHP_COMPOSER_STEP_ID,
      phase: "build",
      command: composerCommandFor(release),
      user: "root",
      buildKeyInputs: { composer: release },
    },
  ];
};
