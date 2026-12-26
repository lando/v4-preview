import {
  PortablePath,
  type ServiceConfig,
  ServiceDataVersion,
  canonicalImageReference,
} from "@lando/sdk/schema";
import type { FeatureRef, ServiceFeatureContext } from "@lando/sdk/services";
import { Schema } from "effect";
import { postgresMigration } from "./_postgres-migration.ts";

export const MYSQL_DATA = PortablePath.make("/var/lib/mysql");
export const POSTGRES_DATA = PortablePath.make("/var/lib/postgresql/data");
export const MONGO_DATA = PortablePath.make("/data/db");
export const DATABASE_CLIENT_VERSION_KEY = "@lando/service-lando/database-client-version";

const mysqlRefusal = (direction: "downgrade" | "upgrade") => ({
  direction,
  pattern: String.raw`Invalid MySQL server ${direction}: Cannot ${direction} from (?<dataMajor>\d+)(?<dataMinor>\d{2})\d{2} to (?<imageMajor>\d+)(?<imageMinor>\d{2})\d{2}\b`,
});

const contracts = {
  mariadb: {
    target: MYSQL_DATA,
    label: "MariaDB",
    series: {
      imageVersion: { env: "MARIADB_VERSION", pattern: String.raw`^(?:\d+:)?(\d+\.\d+)` },
      depth: 2,
      records: ["mariadb_upgrade_info", "mysql_upgrade_info"].map((file) => ({
        path: PortablePath.make(`${MYSQL_DATA}/${file}`),
        pattern: String.raw`^(\d+\.\d+\.\d+)`,
      })),
      upgrade: "in-place",
    },
    refusals: [],
  },
  mysql: {
    target: MYSQL_DATA,
    label: "MySQL",
    series: {
      imageVersion: { env: "MYSQL_VERSION", pattern: String.raw`^(\d+\.\d+)` },
      depth: 2,
      records: [
        {
          path: PortablePath.make(`${MYSQL_DATA}/mysql_upgrade_history`),
          pattern: String.raw`"version"\s*:\s*"(\d+\.\d+\.\d+)"`,
        },
        {
          path: PortablePath.make(`${MYSQL_DATA}/mysql.ibd`),
          format: "innodb-dictionary-header",
        },
      ],
      upgrade: "in-place",
    },
    refusals: [mysqlRefusal("downgrade"), mysqlRefusal("upgrade")],
  },
  mongo: {
    target: MONGO_DATA,
    label: "MongoDB",
    refusals: [
      {
        direction: "incompatible",
        pattern: "Invalid featureCompatibilityVersion",
        exitCodes: [62],
        hint: "Use MongoDB's supported upgrade sequence: start the old version and use the setFeatureCompatibilityVersion command to set FCV to that version. Upgrade through each required intermediate series (for example, from 7.0 through 8.0 before a later 8.x) and set FCV as required before moving on.",
      },
    ],
  },
} satisfies Record<string, ServiceDataVersion>;

export type Repository = keyof typeof contracts | "postgres";

const imageRepository = (image: string): string => canonicalImageReference(image).replace(/[:@][^/]*$/u, "");

/** Whether a reference names Docker's official image of that repository, at any tag or digest. */
export const isOfficialImage = (image: string, repository: Repository): boolean =>
  imageRepository(image) === `docker.io/library/${repository}`;

/** Images built on an official one that keep its entrypoint and default command. */
const SAME_LAUNCHER_REPOSITORIES: Partial<Record<Repository, ReadonlyArray<string>>> = {
  postgres: ["docker.io/pgvector/pgvector", "docker.io/postgis/postgis"],
};

/**
 * Whether Lando knows how the service's image starts its server: the official image at any tag
 * or digest, or one that keeps its launcher, as published or with script-only build steps on top.
 */
export const hasKnownLauncher = (
  service: Pick<ServiceConfig, "build" | "image">,
  repository: Repository,
): boolean => {
  if (service.build !== undefined && "context" in service.build) return false;
  if (service.image === undefined) return true;
  return (
    isOfficialImage(service.image, repository) ||
    SAME_LAUNCHER_REPOSITORIES[repository]?.includes(imageRepository(service.image)) === true
  );
};

/** The tag of an official image, or `undefined` for another image or a digest. */
const officialImageTag = (image: string, repository: Repository): string | undefined => {
  const reference = canonicalImageReference(image);
  if (!isOfficialImage(image, repository) || reference.includes("@")) return undefined;
  return /:([^:@/]+)$/u.exec(reference)?.[1];
};

export const officialImageSeries = (
  image: string,
  repository: Repository,
  depth: number,
): string | undefined => {
  const tag = officialImageTag(image, repository);
  const numericTag = /^(\d+(?:\.\d+)*)(?:-[\w.-]+)?$/u.exec(tag ?? "")?.[1];
  const parts = numericTag?.split(".");
  return parts !== undefined && parts.length >= depth ? parts.slice(0, depth).join(".") : undefined;
};

/** Whether an official MySQL tag, such as `lts` or `9`, leaves the series open. */
const isMovingMysqlTag = (image: string): boolean =>
  officialImageTag(image, "mysql") !== undefined && officialImageSeries(image, "mysql", 2) === undefined;

export const databaseClientVersionMetadata = (
  repository: Repository,
  service: ServiceConfig,
): Readonly<Record<string, string>> | undefined => {
  if (service.build !== undefined && "context" in service.build) return undefined;
  const depth = repository === "mariadb" || repository === "mysql" ? 2 : 1;
  const fromImage =
    service.image === undefined ? undefined : officialImageSeries(service.image, repository, depth);
  if (fromImage !== undefined) return { [DATABASE_CLIENT_VERSION_KEY]: fromImage };
  if (repository === "mysql" && service.image !== undefined && isMovingMysqlTag(service.image))
    return undefined;
  if (service.type === undefined) return undefined;
  const separator = service.type.indexOf(":");
  if (separator > 0) {
    const version = service.type.slice(separator + 1);
    if (version.length > 0) return { [DATABASE_CLIENT_VERSION_KEY]: version };
  }
  return undefined;
};

/** The version contract holds whatever image the service runs: only its data and its image decide. */
export const databaseVersionFeature = (repository: keyof typeof contracts, id: string): FeatureRef => ({
  id,
  config: { dataVersion: contracts[repository] satisfies ServiceDataVersion },
});

/** Data can depend on the server's settings, such as the libraries an extension has to preload. */
export const postgresVersionFeature = (id: string, settings: ReadonlyArray<string>): FeatureRef => ({
  id,
  config: {
    dataVersion: {
      target: POSTGRES_DATA,
      label: "PostgreSQL",
      series: {
        imageVersion: { env: "PG_MAJOR", pattern: String.raw`^(\d+)` },
        depth: 1,
        records: [{ path: PortablePath.make(`${POSTGRES_DATA}/PG_VERSION`), pattern: String.raw`^(\d+)` }],
        upgrade: postgresMigration(settings),
      },
      refusals: [
        {
          direction: "compare",
          pattern: String.raw`initialized by PostgreSQL version (?<data>\d+).*this version (?<image>\d+)`,
        },
      ],
    } satisfies ServiceDataVersion,
  },
});

const isDataVersion = Schema.is(ServiceDataVersion);
export const applyDatabaseVersion = (ctx: ServiceFeatureContext) => {
  const contract = ctx.config.dataVersion;
  if (isDataVersion(contract)) ctx.setDataVersion(contract);
};
