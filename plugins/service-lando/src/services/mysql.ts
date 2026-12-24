import {
  DATABASE_FAMILY_LOCAL_CLIENT_ARGS,
  mysqlFamilyToolArgv,
  mysqlFamilyToolNames,
  mysqlFamilyToolShellWord,
} from "@lando/sdk/database-creds";
import { ServiceTypeError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  type LogSource,
  LogSourceId,
  PortablePath,
  type ServiceConfig,
  type ServiceCreds,
  ServiceName,
} from "@lando/sdk/schema";
import { MysqlServiceConfig } from "@lando/sdk/schema/services/mysql";
import { DEFAULT_PASSWORD } from "@lando/sdk/secrets";
import type { ServiceFeatureContext, ServiceFeatureDefinition, ServiceType } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { dataNameFor } from "../app-name.ts";
import { connectionFor } from "./_connection-helpers.ts";
import { familyEnvFor, landoDbEnvFor, resolveServiceCreds } from "./_creds-helpers.ts";
import {
  MYSQL_DATA as DATA_TARGET,
  applyDatabaseVersion,
  databaseVersionFeature,
  runsOfficialImage,
} from "./_data-version.ts";
import { applyDatabaseCnf, claimsCredsAndCnf, setsBinaryLog, validateDatabaseCnf } from "./_database-cnf.ts";
import {
  MYSQL_FAMILY_EXTRA_ARGS,
  configFileDbExtraArgsRemediation,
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

export const MYSQL_VERSIONS = ["8.0", "8.4", "9.7"] as const;
export const MYSQL_ARTIFACTS = {
  "8.0": "mysql:8.0",
  "8.4": "mysql:8.4",
  "9.7": "mysql:9.7",
} as const;
const DEFAULT_IMAGE = MYSQL_ARTIFACTS["8.0"];
export const MYSQL_LISTENER = {
  port: 3306,
  variables: ["MYSQL_TCP_PORT"],
  daemon: "MySQL",
  when: "All MySQL services",
  reserved: [{ port: 33060, use: "X Protocol listener" }],
} as const;
export const MYSQL_FEATURE_ID = "service-lando.mysql";
// Read directly by mysqld, even when host AppArmor blocks the image's
// /etc/my.cnf and its conf.d include directive.
export const MYSQL_CONFIG_TARGET = PortablePath.make("/etc/mysql/my.cnf");
// The image client dials this path from /etc/my.cnf. The same AppArmor denial
// leaves mysqld on its compiled socket, so a catalog launcher Lando owns pins
// this path unless the author supplied config.server.
export const MYSQL_CATALOG_SOCKET = "/var/run/mysqld/mysqld.sock";

/**
 * An option the server rejects stops its first start halfway, and the data directory it
 * leaves behind never starts again. Check the options before the entrypoint creates it.
 * MySQL before 8.0.16 has no --validate-config and would write data files when given it.
 */
const FIRST_START_OPTION_CHECK_SCRIPT = `if [ ! -d "${DATA_TARGET}/mysql" ] && mysqld --no-defaults --verbose --help 2>/dev/null | grep -q "^validate-config"; then
  mysqld "$@" --user=mysql --validate-config || exit 1
fi
exec docker-entrypoint.sh mysqld "$@"`;

const LOCAL_CLIENT_ARGS = DATABASE_FAMILY_LOCAL_CLIENT_ARGS.mysql;

const MYSQL_LOG_SOURCES: ReadonlyArray<LogSource> = [
  {
    id: LogSourceId.make("slow-query"),
    label: "MySQL slow query log",
    path: AbsolutePath.make("/var/lib/mysql/slow.log"),
    stream: "stderr",
    strategy: "follow",
    required: false,
    timestamps: false,
  },
  {
    id: LogSourceId.make("general-query"),
    label: "MySQL general query log",
    path: AbsolutePath.make("/var/lib/mysql/general.log"),
    stream: "stdout",
    strategy: "follow",
    required: false,
    timestamps: false,
  },
];

const mysqlCredsFor = (dataName: string, service: ServiceConfig): ServiceCreds => {
  const authored = service.creds;
  return resolveServiceCreds({
    family: "mysql",
    dataName,
    defaults: { user: "lando", password: DEFAULT_PASSWORD, rootPassword: DEFAULT_PASSWORD },
    ...(authored === undefined ? {} : { authored }),
    ...(service.environment === undefined ? {} : { environment: service.environment }),
  });
};

const applyMysqlFeature = (ctx: ServiceFeatureContext): void => {
  const service = ctx.normalizedConfig;
  const { creds, port } = connectionFor(ctx);

  ctx.setArtifact({ kind: "ref", ref: service.image ?? DEFAULT_IMAGE });
  addEnvRecord(ctx, familyEnvFor("mysql", creds));
  addEnvRecord(ctx, landoDbEnvFor(creds, port));
  ctx.addEnv("MYSQL_TCP_PORT", String(port));
  ctx.addStorage({
    store: ctx.serviceStoreName("mysql-data"),
    target: DATA_TARGET,
    readOnly: false,
  });
  ctx.setHealthcheck(
    commandHealthcheck(
      [
        "sh",
        "-c",
        `MYSQL_PWD="$MYSQL_PASSWORD" exec ${mysqlFamilyToolShellWord("mysql", "admin")} ping -h 127.0.0.1 -P "$1" -u "$MYSQL_USER" ${LOCAL_CLIENT_ARGS.join(" ")} --silent`,
        "mysql-healthcheck",
        String(port),
      ],
      60,
    ),
  );

  applyAuthoredProcessFields(ctx);

  const catalogImages = Object.values(MYSQL_ARTIFACTS);
  const custom = isNonCatalogArtifact(service, catalogImages);
  const processOwned = service.command !== undefined || service.entrypoint !== undefined;
  const serverConfig = addServerConfigMount(ctx, MYSQL_CONFIG_TARGET);
  const hasCnf = applyDatabaseCnf(ctx, "mysql");
  const hasExtraArgs = (service.extraArgs?.length ?? 0) > 0;
  // Official images get a launcher even with no server file and no extraArgs:
  // the socket flag is what makes the image client path exist when /etc/my.cnf
  // is unreadable. An authored server file stays the socket source.
  // Binary logging is off by default so the app user can create triggers and
  // stored functions. A command-line flag would override an option file, so it
  // is omitted when a server file or cnf decides about binary logging.
  // Any other official tag keeps its image defaults: cnf only adds the option check.
  const official = runsOfficialImage(service, DEFAULT_IMAGE, "mysql");
  if (!processOwned && (serverConfig || !custom || (hasCnf && official))) {
    const pinPort = serverConfig || hasExtraArgs;
    const pinSocket = !custom && !serverConfig;
    const checkOptions = (hasCnf || serverConfig || hasExtraArgs) && official;
    const disableBinaryLog = !custom && !serverConfig && !setsBinaryLog(service.cnf);
    ctx.setCommand(
      [
        ...(checkOptions
          ? ["sh", "-c", FIRST_START_OPTION_CHECK_SCRIPT, "lando-mysql"]
          : [mysqlFamilyToolNames("mysql", "server")[0]]),
        ...(pinPort ? [`--port=${port}`] : []),
        ...(pinSocket ? [`--socket=${MYSQL_CATALOG_SOCKET}`] : []),
        ...(disableBinaryLog ? ["--skip-log-bin"] : []),
      ],
      custom ? undefined : MYSQL_FAMILY_EXTRA_ARGS,
    );
  }
  applyDatabaseVersion(ctx);
};

export const mysqlServiceFeature: ServiceFeatureDefinition = {
  id: MYSQL_FEATURE_ID,
  schema: Schema.Unknown,
  priority: 600,
  validateEffective: claimsCredsAndCnf(MYSQL_FEATURE_ID),
  declareEndpoints: (ctx) =>
    Effect.sync(() => servicePortEndpoints(ctx, { port: connectionFor(ctx).port, protocol: "tcp" })),
  apply: serviceFeatureApply(MYSQL_FEATURE_ID, "mysql service feature failed to apply", applyMysqlFeature),
};

const mysqlToolingForConnection: NonNullable<ServiceType["toolingForConnection"]> = (name, connection) =>
  connection.family !== "mysql"
    ? {}
    : {
        mysql: {
          description: "Open the MySQL client for this service.",
          dir: PortablePath.make("/"),
          service: name,
          cmd: mysqlFamilyToolArgv("mysql", "client", [
            "-h",
            "127.0.0.1",
            "-P",
            String(connection.port),
            "-u",
            connection.creds.user,
            ...LOCAL_CLIENT_ARGS,
            connection.creds.database,
          ]),
          wrapper: true,
          env: { MYSQL_PWD: connection.creds.password },
        },
      };

const selectPort = primaryPortSelector(MYSQL_LISTENER);
const makeMysqlServiceType = (id: string, image?: string): ServiceType => ({
  id,
  name: "mysql",
  base: "lando",
  plannedPort: selectPort,
  extraArgsRemediation: configFileDbExtraArgsRemediation(Object.values(MYSQL_ARTIFACTS), "MySQL"),
  versions: MYSQL_VERSIONS,
  artifacts: MYSQL_ARTIFACTS,
  identity: rootIdentity(),
  schema: MysqlServiceConfig,
  toolingForConnection: mysqlToolingForConnection,
  resolve: (input) => {
    if (id !== "mysql" && input.service.image !== undefined && input.service.image !== image) {
      return Effect.fail(
        new ServiceTypeError({
          message: "A versioned MySQL type cannot be combined with image.",
          issues: [
            {
              path: ["image"],
              message: "A versioned MySQL type cannot be combined with image.",
              suggestion: "Remove image or use unversioned type: mysql for an unverified custom image.",
            },
          ],
          serviceType: id,
          remediation: "Remove image or use unversioned type: mysql for an unverified custom image.",
        }),
      );
    }
    return serviceTypeResolve(id, "mysql service type failed to resolve", () => {
      const creds = mysqlCredsFor(dataNameFor(input), input.service);
      const port = selectPort(input.service);
      assertListenerConfig(input.service, MYSQL_LISTENER);
      validateDatabaseCnf(input.service, "mysql");
      return {
        base: "lando",
        connection: { family: "mysql", creds, port },
        normalizedConfig: {
          ...input.service,
          type: id,
          ...(image === undefined ? {} : { image }),
          creds,
          environment: { ...input.service.environment, ...familyEnvFor("mysql", creds) },
        },
        logSources: MYSQL_LOG_SOURCES,
        features: [
          databaseVersionFeature("mysql", {
            id: MYSQL_FEATURE_ID,
            service: input.service,
            image: image ?? input.service.image ?? DEFAULT_IMAGE,
          }),
        ],
        tooling: mysqlToolingForConnection(ServiceName.make(input.name), { family: "mysql", creds, port }),
      };
    });
  },
});

export const mysql80ServiceType = makeMysqlServiceType("mysql:8.0", MYSQL_ARTIFACTS["8.0"]);
export const mysql84ServiceType = makeMysqlServiceType("mysql:8.4", MYSQL_ARTIFACTS["8.4"]);
export const mysql97ServiceType = makeMysqlServiceType("mysql:9.7", MYSQL_ARTIFACTS["9.7"]);
export const mysqlServiceType = makeMysqlServiceType("mysql");
