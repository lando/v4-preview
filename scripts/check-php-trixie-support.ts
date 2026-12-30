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
 *   bun run scripts/check-php-trixie-support.ts mailpit [php]
 *   bun run scripts/check-php-trixie-support.ts isolation [php]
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
import { PHP_IMAP_LIBC_CLIENT_PINS } from "../plugins/service-lando/src/services/php-imap-libc-client.ts";
import { msmtpBuildStepCommand, msmtpPinFor } from "../plugins/service-lando/src/services/php-msmtp.ts";
import { phpPrerequisitesCommand } from "../plugins/service-lando/src/services/php-prerequisites.ts";
import { type PhpBuildCheck, parseSupportedPhpVersion, runPhpBuildChecks } from "./php-build-check.ts";

const TRIXIE_PHP_VERSIONS = [
  "8.3",
  "8.4",
  "8.5",
  "8.6",
] as const satisfies ReadonlyArray<SupportedPhpVersion>;
const USAGE = `Usage: bun run scripts/check-php-trixie-support.ts smoke|extensions|db-clients|msmtp|mailpit|isolation [php] [via]
This script always uses trixie tags.`;
const DB_PASSWORD = "lando-trixie";
const MAILPIT_IMAGE = "axllent/mailpit:v1.30.1";
const MAILPIT_API_PORT = 18025;

const trixieImage = (php: SupportedPhpVersion, via: PhpVia): string => {
  const override = process.env.LANDO_PHP_IMAGE;
  return override === undefined || override === "" ? phpImageFor(php, via, "trixie") : override;
};

const platformDockerArgs = (): ReadonlyArray<string> => {
  const platform = process.env.LANDO_PHP_DOCKER_PLATFORM;
  return platform === undefined || platform === "" ? [] : ["--platform", platform];
};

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
      image: trixieImage(php, via),
      dockerArgs: platformDockerArgs(),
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
      image: trixieImage(php, "cli"),
      dockerArgs: platformDockerArgs(),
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

/** Fails if a Debian bookworm archive package, or a leftover bookworm apt source, is present. */
const bookwormIsolationShell = (kind: "mariadb" | "mysql" | "imap"): string => {
  const list =
    kind === "imap"
      ? ""
      : `test ! -e /etc/apt/sources.list.d/${kind}.list
test ! -e /etc/apt/keyrings/${kind}.gpg`;
  return `
set -eu
${list}
if grep -R --include='*.list' -E '(^|[[:space:]])bookworm($|[[:space:]])' /etc/apt 2>/dev/null; then
  echo "bookworm apt source still present after the install"
  grep -R --include='*.list' -n bookworm /etc/apt || true
  exit 1
fi
leaks=$(dpkg-query -W -f='\${db:Status-Abbrev}\\t\${Package}\\t\${Version}\\n' | awk -F '\\t' '
  $1 !~ /^ii/ { next }
  pkg=$2; ver=$3
  if (ver ~ /maria~deb12/) next
  if (pkg ~ /^(mysql-community-|mysql-common|libmysql)/ && ver ~ /debian12/) next
  if (pkg ~ /^(libc-client2007e|libc-client2007e-dev|mlock)$/) next
  if (ver ~ /\\+deb12/ || ver ~ /deb12/ || ver ~ /bookworm/) print pkg " " ver
')
if [ -n "$leaks" ]; then
  echo "Debian bookworm packages leaked into the trixie image:"
  printf '%s\\n' "$leaks"
  exit 1
fi
`.trim();
};

type ClientInstall = {
  readonly family: "mariadb" | "mysql" | "postgres";
  readonly version: string;
};

const clientInstalls = (): ReadonlyArray<ClientInstall> => [
  ...PHP_DB_CLIENT_VERSIONS.mariadb.map((version) => ({ family: "mariadb" as const, version })),
  ...PHP_DB_CLIENT_VERSIONS.mysql.map((version) => ({ family: "mysql" as const, version })),
  ...PHP_DB_CLIENT_VERSIONS.postgres.map((version) => ({ family: "postgres" as const, version })),
];

const clientHost = (install: ClientInstall): string =>
  `trixie-${install.family}-${install.version.replaceAll(".", "")}`;

const usesVendorBookworm = (install: ClientInstall): boolean =>
  (install.family === "mariadb" && install.version !== "11.8") ||
  (install.family === "mysql" && install.version === "8.0");

const connectShell = (install: ClientInstall): string => {
  if (install.family === "postgres") {
    return `PGPASSWORD="$LANDO_DB_PASSWORD" psql -h "$LANDO_DB_HOST" -U postgres -c 'SELECT version(); SELECT 1 AS ok;'`;
  }
  const isolation = usesVendorBookworm(install) ? `${bookwormIsolationShell(install.family)}\n` : "";
  if (install.family === "mysql") {
    return `${isolation}mysql --ssl-mode=DISABLED -h "$LANDO_DB_HOST" -uroot -p"$LANDO_DB_PASSWORD" -e 'SELECT VERSION(); SELECT 1 AS ok;'`;
  }
  return `${isolation}mariadb -h "$LANDO_DB_HOST" -uroot -p"$LANDO_DB_PASSWORD" -e 'SELECT VERSION(); SELECT 1 AS ok;'`;
};

const dbClientChecks = (
  phpVersions: ReadonlyArray<SupportedPhpVersion>,
  network: string,
): ReadonlyArray<PhpBuildCheck> =>
  phpVersions.flatMap((php) =>
    clientInstalls().map((install) => {
      const [step] = phpDbClientBuildStepsForSources([install], "debian-trixie");
      if (step === undefined) throw new TypeError(`No ${install.family}:${install.version} client step.`);
      return {
        subject: `trixie ${php} ${install.family} ${install.version} client`,
        image: trixieImage(php, "cli"),
        step,
        dockerArgs: ["--network", network, ...platformDockerArgs()],
        env: { LANDO_DB_HOST: clientHost(install), LANDO_DB_PASSWORD: DB_PASSWORD },
        verify: { shell: connectShell(install) },
      };
    }),
  );

const msmtpChecks = (): ReadonlyArray<PhpBuildCheck> => {
  const pin = msmtpPinFor("debian-trixie");
  return versions(process.argv[3]).map((php) => ({
    subject: `trixie ${php} msmtp`,
    image: trixieImage(php, "cli"),
    dockerArgs: platformDockerArgs(),
    step: {
      id: "service-lando.php:mailpit",
      phase: "build" as const,
      command: msmtpBuildStepCommand(pin, { host: "mailpit", port: 1025 }),
      user: "root",
    },
    verify: { shell: 'msmtp --version && test "$(id -u www-data)" = 33' },
  }));
};

const isolationChecks = (): ReadonlyArray<PhpBuildCheck> => {
  const php = process.argv[3] === undefined ? "8.3" : parseSupportedPhpVersion(process.argv[3]);
  const imap = phpExtensionsBuildStep(php, ["imap"], "trixie");
  if (imap === undefined) throw new TypeError(`PHP ${php} has no imap extension step.`);
  const amd64Imap = PHP_IMAP_LIBC_CLIENT_PINS.amd64.version;
  const arm64Imap = PHP_IMAP_LIBC_CLIENT_PINS.arm64.version;
  return [
    {
      subject: `trixie ${php} imap bookworm uw-imap isolation`,
      image: trixieImage(php, "cli"),
      dockerArgs: platformDockerArgs(),
      before: phpPrerequisitesCommand(php, "trixie"),
      step: imap,
      verify: {
        shell: `
set -eu
php -r 'if (!extension_loaded("imap")) { fwrite(STDERR, "imap is not loaded\\n"); exit(1); } echo "imap loaded\\n";'
${bookwormIsolationShell("imap")}
arch=$(dpkg --print-architecture)
if [ "$arch" = amd64 ]; then expected="${amd64Imap}"; elif [ "$arch" = arm64 ]; then expected="${arm64Imap}"; else echo "unsupported arch $arch"; exit 1; fi
dpkg-query -W libc-client2007e libc-client2007e-dev mlock
test "$(dpkg-query -W -f='\${Version}' libc-client2007e)" = "$expected"
`.trim(),
      },
    },
  ];
};

const run = async (
  command: ReadonlyArray<string>,
): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
  const child = Bun.spawn([...command], { stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
};

const mustRun = async (command: ReadonlyArray<string>): Promise<string> => {
  const result = await run(command);
  if (result.exitCode !== 0) {
    throw new Error(
      `${command.join(" ")} failed (${String(result.exitCode)}):\n${result.stdout}\n${result.stderr}`,
    );
  }
  return result.stdout;
};

const waitFor = async (name: string, args: ReadonlyArray<string>): Promise<void> => {
  for (let attempt = 0; attempt < 90; attempt += 1) {
    const result = await run(["docker", "exec", name, ...args]);
    if (result.exitCode === 0) return;
    await Bun.sleep(2000);
  }
  throw new Error(`${name} did not become ready`);
};

const withNetwork = async (prefix: string, body: (network: string) => Promise<void>): Promise<void> => {
  const network = `${prefix}-${String(process.pid)}`;
  await mustRun(["docker", "network", "create", network]);
  try {
    await body(network);
  } finally {
    const ps = await run(["docker", "ps", "-aq", "--filter", `network=${network}`]);
    const ids = ps.stdout
      .trim()
      .split("\n")
      .filter((id) => id.length > 0);
    if (ids.length > 0) await run(["docker", "rm", "-f", ...ids]);
    await run(["docker", "network", "rm", network]);
  }
};

const startDatabaseServers = async (network: string): Promise<void> => {
  const servers = [
    ...PHP_DB_CLIENT_VERSIONS.mariadb.map((version) => ({
      name: clientHost({ family: "mariadb", version }),
      image: `mariadb:${version}`,
      env: ["MARIADB_ROOT_PASSWORD", "MYSQL_ROOT_PASSWORD"] as const,
      ready: [
        "sh",
        "-c",
        `mariadb-admin ping -uroot -p${DB_PASSWORD} --silent || mysqladmin ping -uroot -p${DB_PASSWORD} --silent`,
      ] as const,
    })),
    ...PHP_DB_CLIENT_VERSIONS.mysql.map((version) => ({
      name: clientHost({ family: "mysql", version }),
      image: `mysql:${version}`,
      env: ["MYSQL_ROOT_PASSWORD"] as const,
      ready: ["mysqladmin", "ping", "-uroot", `-p${DB_PASSWORD}`] as const,
    })),
    ...PHP_DB_CLIENT_VERSIONS.postgres.map((version) => ({
      name: clientHost({ family: "postgres", version }),
      image: `postgres:${version}`,
      env: ["POSTGRES_PASSWORD"] as const,
      ready: ["pg_isready", "-U", "postgres"] as const,
    })),
  ];
  await Promise.all(
    servers.map(async (server) => {
      const envArgs = server.env.flatMap((name) => ["-e", `${name}=${DB_PASSWORD}`]);
      await mustRun([
        "docker",
        "run",
        "-d",
        "--network",
        network,
        "--name",
        server.name,
        ...envArgs,
        server.image,
      ]);
    }),
  );
  await Promise.all(servers.map((server) => waitFor(server.name, server.ready)));
};

const runDbClientLive = async (): Promise<void> => {
  await withNetwork("lando-php-trixie-db", async (network) => {
    await startDatabaseServers(network);
    await runPhpBuildChecks(dbClientChecks(versions(process.argv[3]), network));
  });
};

const mailpitApi = async (path: string, init?: RequestInit): Promise<Response> => {
  const response = await fetch(`http://127.0.0.1:${String(MAILPIT_API_PORT)}${path}`, init);
  if (!response.ok) {
    throw new Error(`Mailpit ${path} returned ${String(response.status)}: ${await response.text()}`);
  }
  return response;
};

const runMailpitDelivery = async (): Promise<void> => {
  const pin = msmtpPinFor("debian-trixie");
  const phpVersions = versions(process.argv[3]);
  const name = `lando-php-trixie-mailpit-${String(process.pid)}`;
  await mustRun([
    "docker",
    "run",
    "-d",
    "--name",
    name,
    "-p",
    `${String(MAILPIT_API_PORT)}:8025`,
    MAILPIT_IMAGE,
  ]);
  try {
    const ip = (
      await mustRun([
        "docker",
        "inspect",
        "-f",
        "{{range.NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
        name,
      ])
    ).trim();
    if (ip.length === 0) throw new Error("Mailpit container has no IP address");
    for (let attempt = 0; attempt < 30; attempt += 1) {
      try {
        await mailpitApi("/api/v1/info");
        break;
      } catch {
        if (attempt === 29) throw new Error("Mailpit API did not become ready");
        await Bun.sleep(1000);
      }
    }
    for (const php of phpVersions) {
      const subject = `trixie-php-${php}-msmtp`;
      await mailpitApi("/api/v1/messages", { method: "DELETE" });
      const check: PhpBuildCheck = {
        subject: `trixie ${php} msmtp Mailpit delivery`,
        image: trixieImage(php, "cli"),
        step: {
          id: "service-lando.php:mailpit",
          phase: "build",
          command: msmtpBuildStepCommand(pin, { host: "mailpit", port: 1025 }),
          user: "root",
        },
        dockerArgs: ["--add-host", `mailpit:${ip}`, ...platformDockerArgs()],
        verify: {
          shell: `
set -eu
test "$(id -u www-data)" = 33
msmtp --version
php -r 'if (!mail("inbox@example.test", ${JSON.stringify(subject)}, "hello from php ${php} on trixie")) { fwrite(STDERR, "mail() failed\\n"); exit(1); }'
`.trim(),
        },
      };
      await runPhpBuildChecks([check]);
      if (process.exitCode === 1) return;
      const body = (await mailpitApi("/api/v1/messages").then((response) => response.json())) as {
        messages_count?: number;
        messages?: ReadonlyArray<{ Subject?: string }>;
      };
      const subjects = (body.messages ?? []).map((message) => message.Subject ?? "");
      if ((body.messages_count ?? 0) < 1 || !subjects.includes(subject)) {
        process.stderr.write(
          `Mailpit did not receive ${subject}. messages_count=${String(body.messages_count ?? 0)} subjects=${JSON.stringify(subjects)}\n`,
        );
        process.exitCode = 1;
        return;
      }
      process.stdout.write(`Mailpit received ${subject}\n`);
    }
  } finally {
    await run(["docker", "rm", "-f", name]);
  }
};

const mode = process.argv[2];
if (mode === "smoke") await runPhpBuildChecks(smokeChecks());
else if (mode === "extensions") await runPhpBuildChecks(extensionChecks());
else if (mode === "db-clients") await runDbClientLive();
else if (mode === "msmtp") await runPhpBuildChecks(msmtpChecks());
else if (mode === "mailpit") await runMailpitDelivery();
else if (mode === "isolation") await runPhpBuildChecks(isolationChecks());
else throw new TypeError(USAGE);
