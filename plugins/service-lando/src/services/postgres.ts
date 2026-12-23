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
  databaseVersionFeature,
} from "./_data-version.ts";
import {
  DATA_DIRECTORY_EXTRA_ARGS_REMEDIATION,
  PORT_EXTRA_ARGS_REMEDIATION,
  RESERVED_LONG_PORT,
  configFileDbExtraArgsRemediation,
  extraArgsCommandOptions,
  isNonCatalogArtifact,
} from "./_extra-args.ts";
import {
  addEnvRecord,
  commandHealthcheck,
  rootIdentity,
  serviceFeatureApply,
  serviceTypeResolve,
} from "./_feature-helpers.ts";
import { assertListenerConfig, primaryPortSelector, servicePortEndpoints } from "./_port-helpers.ts";
import { applyAuthoredProcessFields } from "./_process-helpers.ts";
import { addServerConfigMount } from "./_volume-helpers.ts";

export const POSTGRES_VERSIONS = ["15", "16", "17", "18", "19"] as const;
const ARTIFACTS = {
  "15": "postgres:15",
  "16": "postgres:16",
  "17": "postgres:17",
  "18": "postgres:18",
  "19": "postgres:19",
} as const;
export const POSTGRES_DEFAULT_VERSION = "16";
const DEFAULT_IMAGE = ARTIFACTS[POSTGRES_DEFAULT_VERSION];
export const POSTGRES_LISTENER = {
  port: 5432,
  variables: ["PGPORT"],
  daemon: "Postgres",
  when: "All PostgreSQL services",
} as const;
export const POSTGRES_FEATURE_ID = "service-lando.postgres";
export const POSTGRES_CONFIG_TARGET = PortablePath.make("/etc/lando/postgresql.conf");

const credsFor = (input: {
  readonly appName?: string | undefined;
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

  const catalogImages = Object.values(ARTIFACTS);
  const custom = isNonCatalogArtifact(service, catalogImages);
  const processOwned = service.command !== undefined || service.entrypoint !== undefined;
  const serverConfig = addServerConfigMount(ctx, POSTGRES_CONFIG_TARGET);
  const hasExtraArgs = (service.extraArgs?.length ?? 0) > 0;
  if (!processOwned && (serverConfig || (!custom && hasExtraArgs))) {
    ctx.setCommand(
      [
        "postgres",
        ...(serverConfig ? ["-c", `config_file=${POSTGRES_CONFIG_TARGET}`] : []),
        "-c",
        `port=${port}`,
      ],
      custom
        ? undefined
        : extraArgsCommandOptions([
            RESERVED_LONG_PORT,
            {
              form: "long",
              name: "config-file",
              remediation: "Set config.server instead of --config-file in extraArgs.",
            },
            {
              form: "long",
              name: "config_file",
              remediation: "Set config.server instead of --config_file in extraArgs.",
            },
            { form: "short", name: "p", remediation: PORT_EXTRA_ARGS_REMEDIATION, takesValue: true },
            {
              form: "short",
              name: "D",
              remediation: DATA_DIRECTORY_EXTRA_ARGS_REMEDIATION,
              takesValue: true,
            },
            { form: "postgres-c", key: "data_directory", remediation: DATA_DIRECTORY_EXTRA_ARGS_REMEDIATION },
            {
              form: "postgres-c",
              key: "port",
              remediation: PORT_EXTRA_ARGS_REMEDIATION,
            },
            {
              form: "postgres-c",
              key: "config_file",
              remediation: "Set config.server instead of -c config_file= in extraArgs.",
            },
          ]),
    );
  }

  applyAuthoredProcessFields(ctx);
  applyDatabaseVersion(ctx);
};

export const postgresServiceFeature: ServiceFeatureDefinition = {
  id: POSTGRES_FEATURE_ID,
  schema: Schema.Unknown,
  priority: 600,
  validateEffective: claimsCreds(POSTGRES_FEATURE_ID),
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
  extraArgsRemediation: configFileDbExtraArgsRemediation(Object.values(ARTIFACTS), "Postgres"),
  versions: POSTGRES_VERSIONS,
  artifacts: ARTIFACTS,
  identity: rootIdentity(),
  schema: Schema.Unknown,
  toolingForConnection: postgresToolingForConnection,
  resolve: (input) => {
    return serviceTypeResolve("postgres", "postgres service type failed to resolve", () => {
      const creds = credsFor(input);
      const port = selectPort(input.service);
      assertListenerConfig(input.service, POSTGRES_LISTENER);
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
          databaseVersionFeature("postgres", {
            id: POSTGRES_FEATURE_ID,
            service: input.service,
            image: input.service.image ?? DEFAULT_IMAGE,
          }),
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
