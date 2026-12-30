import { PortablePath, type ServiceConfig, type ServiceCreds, ServiceName } from "@lando/sdk/schema";
import { DEFAULT_PASSWORD } from "@lando/sdk/secrets";
import type { ServiceFeatureContext, ServiceFeatureDefinition, ServiceType } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { dataNameFor } from "../app-name.ts";
import { connectionFor } from "./_connection-helpers.ts";
import { claimsCreds, familyEnvFor, landoDbEnvFor, resolveServiceCreds } from "./_creds-helpers.ts";
import {
  POSTGRES_DATA as DATA_TARGET,
  applyDatabaseVersion,
  databaseClientVersionMetadata,
  hasKnownLauncher,
  postgresVersionFeature,
} from "./_data-version.ts";
import {
  DATA_DIRECTORY_EXTRA_ARGS_REMEDIATION,
  PORT_EXTRA_ARGS_REMEDIATION,
  configFileDbExtraArgsRemediation,
  extraArgsCommandOptions,
} from "./_extra-args.ts";
import {
  addEnvRecord,
  commandHealthcheck,
  rootIdentity,
  serviceFeatureApply,
  serviceTypeResolve,
} from "./_feature-helpers.ts";
import { assertListenerConfig, primaryPortSelector, servicePortEndpoints } from "./_port-helpers.ts";
import {
  postgresConfArgs,
  postgresImageSettings,
  postgresServerSettings,
  validatePostgresConf,
} from "./_postgres-conf.ts";
import { postgresMigration } from "./_postgres-migration.ts";
import { applyAuthoredProcessFields } from "./_process-helpers.ts";
import { addConfigFileMount } from "./_volume-helpers.ts";

export const POSTGRES_VERSIONS = ["15", "16", "17", "18", "19"] as const;
const ARTIFACTS = {
  "15": "postgres:15",
  "16": "postgres:16",
  "17": "postgres:17",
  "18": "postgres:18",
  "19": "postgres:19",
} as const;
/** The major an unversioned `type: postgres` runs, and the PHP image's client when no version is known. */
export const POSTGRES_DEFAULT_VERSION = "18" satisfies keyof typeof ARTIFACTS;
const DEFAULT_IMAGE = ARTIFACTS[POSTGRES_DEFAULT_VERSION];
export const POSTGRES_LISTENER = {
  port: 5432,
  variables: ["PGPORT"],
  daemon: "Postgres",
  when: "All PostgreSQL services",
} as const;
export const POSTGRES_FEATURE_ID = "service-lando.postgres";
export const POSTGRES_CONFIG_TARGET = PortablePath.make("/etc/lando/postgresql.conf");

/**
 * A setting the server rejects stops its first start halfway, and later starts accept the
 * data directory it leaves behind without ever creating the app's user and database there.
 * Check the settings before the entrypoint creates that directory.
 * PostgreSQL 15 and later also size shared memory for the check, which loads the preload
 * libraries and settles limits that depend on each other. That needs a data directory, so
 * the check makes a throwaway one with the image's default initdb options.
 */
const FIRST_START_SETTINGS_CHECK_SCRIPT = `drop=
if [ ! -s "$PGDATA/PG_VERSION" ] &&
  { [ "$(id -u)" != 0 ] || drop=$(command -v gosu || command -v su-exec); } &&
  scratch=$(mktemp -d 2>/dev/null); then
  as_postgres() { if [ -n "$drop" ]; then "$drop" postgres "$@"; else "$@"; fi; }
  refuse() { rm -rf "$scratch"; exit 1; }
  : > "$scratch/postgresql.conf"
  : > "$scratch/postgresql.auto.conf"
  [ -z "$drop" ] || chown -R postgres "$scratch"
  as_postgres postgres -D "$scratch" -C data_directory "$@" > /dev/null || refuse
  data="$scratch/data"
  if [ "\${PG_MAJOR%%.*}" -ge 15 ] 2>/dev/null && [ -z "$POSTGRES_INITDB_ARGS" ] &&
    as_postgres initdb --no-sync -U postgres -A trust -D "$data" > /dev/null 2>&1; then
    as_postgres postgres -D "$data" -c "data_directory=$data" -C shared_memory_size "$@" > /dev/null || refuse
  fi
  rm -rf "$scratch"
fi
exec docker-entrypoint.sh postgres "$@"`;

const CONFIG_FILE_REMEDIATION = "Set configFiles.server instead of setting config_file in extraArgs.";
const POSTGRES_EXTRA_ARGS = extraArgsCommandOptions([
  { form: "short", name: "p", remediation: PORT_EXTRA_ARGS_REMEDIATION, takesValue: true },
  { form: "short", name: "D", remediation: DATA_DIRECTORY_EXTRA_ARGS_REMEDIATION, takesValue: true },
  { form: "postgres-setting", name: "port", remediation: PORT_EXTRA_ARGS_REMEDIATION },
  { form: "postgres-setting", name: "data_directory", remediation: DATA_DIRECTORY_EXTRA_ARGS_REMEDIATION },
  { form: "postgres-setting", name: "config_file", remediation: CONFIG_FILE_REMEDIATION },
]);

const credsFor = (input: {
  readonly appName: string;
  readonly dataName?: string | undefined;
  readonly appRoot: string;
  readonly service: ServiceConfig;
}): ServiceCreds => {
  const authored = input.service.creds;
  return resolveServiceCreds({
    family: "postgres",
    dataName: dataNameFor(input),
    defaults: { user: "lando", password: DEFAULT_PASSWORD },
    ...(authored === undefined ? {} : { authored }),
    ...(input.service.environment === undefined ? {} : { environment: input.service.environment }),
  });
};

const applyPostgresFeature = (ctx: ServiceFeatureContext): void => {
  const service = ctx.normalizedConfig;
  const { creds, port } = connectionFor(ctx);

  ctx.setArtifact({ kind: "ref", ref: service.image ?? DEFAULT_IMAGE });
  addEnvRecord(ctx, familyEnvFor("postgres", creds));
  addEnvRecord(ctx, landoDbEnvFor(creds, port));
  // Postgres 18+ images default PGDATA to /var/lib/postgresql/<major>/docker and refuse to boot
  // with a volume at the pre-18 path, so every major keeps its data on the Lando volume.
  ctx.addEnv("PGDATA", DATA_TARGET);
  // The server, the image's init scripts, and in-container clients all read PGPORT.
  ctx.addEnv("PGPORT", String(port));
  ctx.addStorage({
    store: ctx.serviceStoreName("postgresql-data"),
    target: DATA_TARGET,
    readOnly: false,
  });
  // Probe over TCP: the image's first-boot init server listens only on the unix socket.
  ctx.setHealthcheck(
    commandHealthcheck(
      ["pg_isready", "-h", "127.0.0.1", "-p", String(port), "-U", creds.user, "-d", creds.database],
      30,
    ),
  );

  const knownLauncher = hasKnownLauncher(service, "postgres");
  const processOwned = service.command !== undefined || service.entrypoint !== undefined;
  const serverConfig = addConfigFileMount(ctx, "server", POSTGRES_CONFIG_TARGET);
  const confArgs = postgresConfArgs(service.conf);
  const hasExtraArgs = (service.extraArgs?.length ?? 0) > 0;
  if (!processOwned && (serverConfig || (knownLauncher && (confArgs.length > 0 || hasExtraArgs)))) {
    ctx.setCommand(
      [
        ...(knownLauncher ? ["sh", "-c", FIRST_START_SETTINGS_CHECK_SCRIPT, "lando-postgres"] : ["postgres"]),
        ...(serverConfig ? ["-c", `config_file=${POSTGRES_CONFIG_TARGET}`] : []),
        ...confArgs,
        "-c",
        `port=${port}`,
      ],
      knownLauncher ? POSTGRES_EXTRA_ARGS : undefined,
    );
  }

  applyAuthoredProcessFields(ctx);
  applyDatabaseVersion(ctx);
};

export const postgresServiceFeature: ServiceFeatureDefinition = {
  id: POSTGRES_FEATURE_ID,
  schema: Schema.Unknown,
  priority: 600,
  validateEffective: claimsCreds(POSTGRES_FEATURE_ID, "conf", "configFiles.server"),
  declareEndpoints: (ctx) =>
    Effect.sync(() => servicePortEndpoints(ctx, { port: connectionFor(ctx).port, protocol: "tcp" })),
  apply: serviceFeatureApply(
    POSTGRES_FEATURE_ID,
    "postgres service feature failed to apply",
    applyPostgresFeature,
  ),
};

const postgresToolingForConnection: NonNullable<ServiceType["toolingForConnection"]> = (name, connection) =>
  connection.family !== "postgres"
    ? {}
    : {
        psql: {
          description: "Open the PostgreSQL client for this service.",
          dir: PortablePath.make("/"),
          service: name,
          cmd: [
            "psql",
            "-p",
            String(connection.port),
            "-U",
            connection.creds.user,
            "-d",
            connection.creds.database,
          ],
          wrapper: true,
          env: { PGPASSWORD: connection.creds.password },
        },
      };

const selectPort = primaryPortSelector(POSTGRES_LISTENER);
export const postgresServiceType: ServiceType = {
  id: "postgres",
  name: "postgres",
  base: "lando",
  plannedPort: selectPort,
  extraArgsRemediation: configFileDbExtraArgsRemediation("postgres", "Postgres"),
  versions: POSTGRES_VERSIONS,
  artifacts: ARTIFACTS,
  identity: rootIdentity(),
  schema: Schema.Unknown,
  migrationForImageCommand: (command) => {
    const settings = postgresImageSettings(command);
    return settings.length === 0 ? undefined : postgresMigration(settings);
  },
  toolingForConnection: postgresToolingForConnection,
  resolve: (input) => {
    return serviceTypeResolve("postgres", "postgres service type failed to resolve", () => {
      const creds = credsFor(input);
      const port = selectPort(input.service);
      assertListenerConfig(input.service, POSTGRES_LISTENER);
      validatePostgresConf(input.service);
      const clientVersionMetadata = databaseClientVersionMetadata("postgres", input.service);
      return {
        base: "lando",
        connection: { family: "postgres", creds, port },
        normalizedConfig: {
          ...input.service,
          type: "postgres",
          creds,
          environment: {
            ...input.service.environment,
            ...familyEnvFor("postgres", creds),
          },
        },
        features: [
          postgresVersionFeature(
            POSTGRES_FEATURE_ID,
            postgresServerSettings(input.service, POSTGRES_CONFIG_TARGET),
          ),
        ],
        tooling: postgresToolingForConnection(ServiceName.make(input.name), {
          family: "postgres",
          creds,
          port,
        }),
        ...(clientVersionMetadata === undefined ? {} : { metadata: clientVersionMetadata }),
      };
    });
  },
};
