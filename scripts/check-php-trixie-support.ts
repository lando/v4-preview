#!/usr/bin/env bun
/**
 * Live checks for Debian trixie PHP images. Stock catalog versions stay on
 * bookworm; this script builds the same installers against official
 * php:<version>-<via>-trixie tags.
 *
 *   bun run scripts/check-php-trixie-support.ts smoke
 *   bun run scripts/check-php-trixie-support.ts extensions [php]
 *   bun run scripts/check-php-trixie-support.ts db-clients [php]
 *   bun run scripts/check-php-trixie-support.ts msmtp [php]
 */
import {
  PHP_VIA_MODES,
  type PhpVia,
  type SupportedPhpVersion,
  phpImageFor,
} from "../plugins/service-lando/src/services/default-images.ts";
import { PHP_DB_CLIENT_VERSIONS } from "../plugins/service-lando/src/services/php-db-client.ts";
import { phpDbClientBuildStepsForSources } from "../plugins/service-lando/src/services/php-db-client-sources.ts";
import { installablePhpExtensions } from "../plugins/service-lando/src/services/php-extension-catalog.ts";
import { phpExtensionsBuildStep } from "../plugins/service-lando/src/services/php-extensions.ts";
import { msmtpBuildStepCommand, msmtpPinFor } from "../plugins/service-lando/src/services/php-msmtp.ts";
import { phpPrerequisitesCommand } from "../plugins/service-lando/src/services/php-prerequisites.ts";
import { type PhpBuildCheck, parseSupportedPhpVersion, runPhpBuildChecks } from "./php-build-check.ts";

const TRIXIE_PHP_VERSIONS = [
  "8.3",
  "8.4",
  "8.5",
  "8.6",
] as const satisfies ReadonlyArray<SupportedPhpVersion>;
const USAGE = `Usage: bun run scripts/check-php-trixie-support.ts smoke|extensions|db-clients|msmtp [php] [via]
Set LANDO_PHP_DEBIAN_SUITE=trixie is not required; this script always uses trixie.`;

const parseVia = (value: string | undefined): PhpVia => {
  const via = PHP_VIA_MODES.find((supported) => supported === value);
  if (via === undefined) throw new TypeError(USAGE);
  return via;
};

const versions = (argument: string | undefined): ReadonlyArray<SupportedPhpVersion> =>
  argument === undefined ? TRIXIE_PHP_VERSIONS : [parseSupportedPhpVersion(argument)];

const vias = (argument: string | undefined): ReadonlyArray<PhpVia> =>
  argument === undefined ? PHP_VIA_MODES : [parseVia(argument)];

const sqliteVerify = `
$version = (new PDO("sqlite::memory:"))->query("select sqlite_version()")->fetchColumn();
$uid = posix_getpwnam("www-data")["uid"] ?? 0;
$problems = [];
if (version_compare((string) $version, "3.45.0", "<")) {
  $problems[] = "sqlite_version $version is less than 3.45";
}
if ($uid !== 33) { $problems[] = "www-data uid is $uid, not 33"; }
foreach (["gd", "pdo_mysql", "pdo_pgsql"] as $name) {
  if (!extension_loaded($name)) { $problems[] = "$name is not loaded"; }
}
if ($problems !== []) { echo implode("\\n", $problems), "\\n"; exit(1); }
echo "sqlite_version=$version www-data=$uid\\n";
`;

const smokeChecks = (): ReadonlyArray<PhpBuildCheck> =>
  versions(process.argv[3]).flatMap((php) =>
    vias(process.argv[4]).map((via) => ({
      subject: `trixie smoke ${php} ${via}`,
      image: phpImageFor(php, via, "trixie"),
      step: {
        id: "service-lando.php:prerequisites",
        phase: "build" as const,
        command: phpPrerequisitesCommand(php, "trixie"),
        user: "root",
      },
      verify: sqliteVerify,
    })),
  );

const extensionChecks = (): ReadonlyArray<PhpBuildCheck> =>
  versions(process.argv[3]).map((php) => {
    const names = installablePhpExtensions(php, "trixie");
    const step = phpExtensionsBuildStep(php, names, "trixie");
    if (step === undefined) throw new TypeError(`PHP ${php} has no installable extensions.`);
    return {
      subject: `trixie all ${String(names.length)} extensions`,
      image: phpImageFor(php, "cli", "trixie"),
      before: phpPrerequisitesCommand(php, "trixie"),
      step,
      verify: `
$problems = [];
$startup = shell_exec("php -d display_errors=stderr -d display_startup_errors=1 -m 2>&1 >/dev/null");
if (trim((string) $startup) !== "") { $problems[] = "PHP printed at startup: " . $startup; }
foreach (${JSON.stringify(names)} as $name) {
  if (!extension_loaded($name)) { $problems[] = "$name is not loaded"; }
}
$im = "";
if (extension_loaded("imagick")) {
  $info = (new Imagick())->getVersion();
  $im = is_array($info) ? (string) ($info["versionString"] ?? "") : "";
  if (!str_contains($im, "ImageMagick 7.")) {
    $problems[] = "ImageMagick is $im, expected 7.x";
  }
}
if ($problems !== []) { echo implode("\\n", $problems), "\\n"; exit(1); }
if ($im !== "") { echo "imagick=$im\\n"; }
`,
    };
  });

const dbClientChecks = (): ReadonlyArray<PhpBuildCheck> => {
  const php = process.argv[3] === undefined ? "8.3" : parseSupportedPhpVersion(process.argv[3]);
  const installs = [
    ...PHP_DB_CLIENT_VERSIONS.mariadb.map((version) => ({ family: "mariadb" as const, version })),
    ...PHP_DB_CLIENT_VERSIONS.mysql.map((version) => ({ family: "mysql" as const, version })),
    ...PHP_DB_CLIENT_VERSIONS.postgres.map((version) => ({ family: "postgres" as const, version })),
  ];
  return installs.map((install) => {
    const [step] = phpDbClientBuildStepsForSources([install], "debian-trixie");
    if (step === undefined) throw new TypeError(`No ${install.family}:${install.version} client step.`);
    const verify =
      install.family === "postgres"
        ? "psql --version"
        : install.family === "mysql"
          ? "mysql --version"
          : "mariadb --version || mysql --version";
    return {
      subject: `trixie ${install.family} ${install.version} client`,
      image: phpImageFor(php, "cli", "trixie"),
      step,
      verify: { shell: verify },
    };
  });
};

const msmtpChecks = (): ReadonlyArray<PhpBuildCheck> => {
  const php = process.argv[3] === undefined ? "8.3" : parseSupportedPhpVersion(process.argv[3]);
  const pin = msmtpPinFor("debian-trixie");
  return [
    {
      subject: "trixie msmtp",
      image: phpImageFor(php, "cli", "trixie"),
      step: {
        id: "service-lando.php:mailpit",
        phase: "build",
        command: msmtpBuildStepCommand(pin, { host: "mail", port: 1025 }),
        user: "root",
      },
      verify: { shell: "msmtp --version && id -u www-data" },
    },
  ];
};

const mode = process.argv[2];
const checks =
  mode === "smoke"
    ? smokeChecks()
    : mode === "extensions"
      ? extensionChecks()
      : mode === "db-clients"
        ? dbClientChecks()
        : mode === "msmtp"
          ? msmtpChecks()
          : undefined;
if (checks === undefined) throw new TypeError(USAGE);
await runPhpBuildChecks(checks);
