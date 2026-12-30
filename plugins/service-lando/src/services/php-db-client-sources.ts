import type { ServiceBuildStepIntent } from "@lando/sdk/services";
import { buildDownload } from "./_build-download.ts";
import { type AptSigningKey, MARIADB_APT_KEY, MYSQL_APT_KEY, PGDG_APT_KEY } from "./php-apt-keys.ts";
import type { PhpDbClientFamily } from "./php-db-client.ts";
import { phpMysqlArmSource } from "./php-mysql-arm.ts";
import type { PhpBaseFamily } from "./php-runtime-policy.ts";

export const PHP_MONGOSH_RELEASE = {
  version: "2.10.0",
  package: "mongodb-mongosh",
  artifacts: {
    amd64: {
      url: "https://github.com/mongodb-js/mongosh/releases/download/v2.10.0/mongodb-mongosh-shared-openssl3_2.10.0_amd64.deb",
      sha256: "6e8f9077126cc628c860d972b00c2df6b5ccb8cc1e0a78fcf87c620981002f98",
    },
    arm64: {
      url: "https://github.com/mongodb-js/mongosh/releases/download/v2.10.0/mongodb-mongosh-shared-openssl3_2.10.0_arm64.deb",
      sha256: "b98b13633e05f80401387c412a72a6c334ec547814c233e16dccd761cc724cf2",
    },
  },
} as const;

type ClientInstall = { readonly family: PhpDbClientFamily; readonly version: string };

type AptInstall = {
  readonly listName: string;
  readonly sourceLine: string;
  readonly key: AptSigningKey;
  readonly packageName: string;
  readonly packageSpec?: string;
};

/**
 * Adds one vendor apt source for a single `apt-get install`, then deletes that
 * list, keyring, and the apt lists. Debian bookworm is never added: the suite
 * in `sourceLine` is the vendor dist (MariaDB.org, MySQL.com, or PGDG). The
 * image's own sources stay the PHP image suite, so libc and friends cannot
 * come from Debian bookworm. Only the named client and the dependency
 * closure of that one install can come from the vendor list.
 */
const aptCommand = (install: AptInstall): string =>
  [
    "set -eux",
    "export DEBIAN_FRONTEND=noninteractive",
    "apt-get -o Acquire::Retries=3 -o APT::Update::Error-Mode=any update",
    "apt-get -o Acquire::Retries=3 install -y --no-install-recommends ca-certificates",
    "mkdir -p /etc/apt/keyrings",
    `printf '%s' '${install.key.keyring}' | base64 -d > /etc/apt/keyrings/${install.listName}.gpg`,
    `printf '%s\\n' "${install.sourceLine}" > /etc/apt/sources.list.d/${install.listName}.list`,
    "apt-get -o Acquire::Retries=3 -o APT::Update::Error-Mode=any update",
    `apt-get -o Acquire::Retries=3 install -y --no-install-recommends ${install.packageSpec ?? install.packageName}`,
    `rm -rf /var/lib/apt/lists/* /etc/apt/sources.list.d/${install.listName}.list /etc/apt/keyrings/${install.listName}.gpg`,
  ].join(" && ");

const mysqlComponent = (version: string): string => {
  switch (version) {
    case "8.0":
      return "mysql-8.0";
    case "8.4":
      return "mysql-8.4-lts";
    case "9.7":
      return "mysql-9.7-lts";
    default:
      throw new RangeError(`Unsupported MySQL client version ${version}`);
  }
};

/**
 * Vendor apt suites for one PHP image family. Bookworm and bullseye keep the
 * bookworm URLs stock images already use. Trixie uses its own dist when the
 * vendor publishes one; MariaDB 10.11/11.4 and MySQL 8.0 have no trixie build
 * and fall back to that vendor's bookworm dist.
 */
const vendorAptSuite = (
  family: PhpBaseFamily,
  product: "mysql" | "mariadb" | "postgres",
  version: string,
): string => {
  if (family !== "debian-trixie") return "bookworm";
  if (product === "mysql" && version === "8.0") return "bookworm";
  if (product === "mariadb" && version !== "11.8") return "bookworm";
  return "trixie";
};

const mysqlSource = (version: string, family: PhpBaseFamily) => {
  const component = mysqlComponent(version);
  const suite = vendorAptSuite(family, "mysql", version);
  const sourceLine = `deb [signed-by=/etc/apt/keyrings/mysql.gpg] https://repo.mysql.com/apt/debian ${suite} ${component}`;
  const { command: armCommand, ...armArtifact } = phpMysqlArmSource(version, family);
  return {
    kind: "apt" as const,
    package: "mysql-community-client",
    packageVersion: version,
    repository: `https://repo.mysql.com/apt/debian ${suite} ${component}`,
    signingKeyFingerprint: MYSQL_APT_KEY.fingerprint,
    architectures: ["amd64", "arm64"] as const,
    artifacts: { arm64: armArtifact },
    verification: {
      kind: "apt-release-signature" as const,
      signingKeyFingerprint: MYSQL_APT_KEY.fingerprint,
    },
    command: `arch=$(dpkg --print-architecture) && case "$arch" in amd64) ${aptCommand({
      listName: "mysql",
      sourceLine,
      key: MYSQL_APT_KEY,
      packageName: "mysql-community-client",
    })} ;; arm64) ${armCommand} ;; *) echo "Unsupported architecture $arch for Oracle MySQL clients. Supported: amd64, arm64." >&2; exit 1 ;; esac`,
  };
};

const mariadbSource = (version: string, family: PhpBaseFamily) => {
  const suite = vendorAptSuite(family, "mariadb", version);
  return {
    kind: "apt" as const,
    package: "mariadb-client",
    packageVersion: version,
    repository: `https://deb.mariadb.org/${version}/debian ${suite} main`,
    signingKeyFingerprint: MARIADB_APT_KEY.fingerprint,
    command: aptCommand({
      listName: "mariadb",
      sourceLine: `deb [signed-by=/etc/apt/keyrings/mariadb.gpg] https://deb.mariadb.org/${version}/debian ${suite} main`,
      key: MARIADB_APT_KEY,
      packageName: "mariadb-client",
      packageSpec: `'mariadb-client=1:${version}.*'`,
    }),
  };
};

const postgresSource = (version: string, family: PhpBaseFamily) => {
  const suite = vendorAptSuite(family, "postgres", version);
  return {
    kind: "apt" as const,
    package: `postgresql-client-${version}`,
    packageVersion: version,
    repository: `https://apt.postgresql.org/pub/repos/apt ${suite}-pgdg main`,
    signingKeyFingerprint: PGDG_APT_KEY.fingerprint,
    command: aptCommand({
      listName: "pgdg",
      sourceLine: `deb [signed-by=/etc/apt/keyrings/pgdg.gpg] https://apt.postgresql.org/pub/repos/apt ${suite}-pgdg main`,
      key: PGDG_APT_KEY,
      packageName: `postgresql-client-${version}`,
    }),
  };
};

const mongodbCommand = (): string => {
  const amd64 = PHP_MONGOSH_RELEASE.artifacts.amd64;
  const arm64 = PHP_MONGOSH_RELEASE.artifacts.arm64;
  return [
    "set -eux",
    "arch=$(dpkg --print-architecture)",
    `if [ "$arch" = amd64 ]; then url="${amd64.url}"; sha="${amd64.sha256}"; elif [ "$arch" = arm64 ]; then url="${arm64.url}"; sha="${arm64.sha256}"; else echo "Unsupported architecture $arch for mongodb client. Supported: amd64, arm64."; exit 1; fi`,
    buildDownload('"$url"', "/tmp/mongosh.deb"),
    'echo "$sha  /tmp/mongosh.deb" | sha256sum -c -',
    "dpkg -i /tmp/mongosh.deb",
    "rm -f /tmp/mongosh.deb",
  ].join(" && ");
};

const mongodbSource = {
  kind: "archive" as const,
  package: PHP_MONGOSH_RELEASE.package,
  packageVersion: PHP_MONGOSH_RELEASE.version,
  artifacts: PHP_MONGOSH_RELEASE.artifacts,
  command: mongodbCommand(),
};

const sourceFor = (install: ClientInstall, family: PhpBaseFamily) => {
  switch (install.family) {
    case "mysql":
      return mysqlSource(install.version, family);
    case "mariadb":
      return mariadbSource(install.version, family);
    case "postgres":
      return postgresSource(install.version, family);
    case "mongodb":
      return mongodbSource;
    default: {
      const exhaustive: never = install.family;
      return exhaustive;
    }
  }
};

export const phpDbClientBuildStepsForSources = (
  installs: ReadonlyArray<ClientInstall>,
  family: PhpBaseFamily = "debian-bookworm",
): ReadonlyArray<ServiceBuildStepIntent> =>
  installs.map((install) => {
    const source = sourceFor(install, family);
    return {
      id: `service-lando.php:db-client:${install.family}`,
      phase: "build",
      command: source.command,
      user: "root",
      dependsOn: ["service-lando.php:prerequisites"],
      buildKeyInputs: {
        dbClient: {
          family: install.family,
          version: install.version,
          source: {
            kind: source.kind,
            package: source.package,
            packageVersion: source.packageVersion,
            ...("repository" in source ? { repository: source.repository } : {}),
            ...("signingKeyFingerprint" in source
              ? { signingKeyFingerprint: source.signingKeyFingerprint }
              : {}),
            ...("architectures" in source ? { architectures: source.architectures } : {}),
            ...("verification" in source ? { verification: source.verification } : {}),
            ...("artifacts" in source ? { artifacts: source.artifacts } : {}),
          },
        },
      },
    };
  });
