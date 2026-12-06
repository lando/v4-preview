import { ServiceTypeError } from "@lando/sdk/errors";
import { PortablePath, ServiceName } from "@lando/sdk/schema";
import { MssqlServiceConfig } from "@lando/sdk/schema/services/mssql";
import { MSSQL_DEFAULT_PASSWORD } from "@lando/sdk/secrets";
import type { ServiceFeatureContext, ServiceFeatureDefinition, ServiceType } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { dataNameFor } from "../app-name.ts";
import { connectionFor } from "./_connection-helpers.ts";
import { claimsCreds, familyEnvFor, landoDbEnvFor, resolveServiceCreds } from "./_creds-helpers.ts";
import { IMAGE_DEFAULT_EXTRA_ARGS_REMEDIATION } from "./_extra-args.ts";
import {
  addEnvRecord,
  commandHealthcheck,
  serviceFeatureApply,
  serviceTypeResolve,
} from "./_feature-helpers.ts";
import { assertListenerConfig, primaryPortSelector, servicePortEndpoints } from "./_port-helpers.ts";
import { applyAuthoredProcessFields } from "./_process-helpers.ts";
import { mssqlHealthcheck } from "./mssql-healthcheck.ts";

export const MSSQL_LISTENER = {
  port: 1433,
  variables: ["MSSQL_TCP_PORT"],
  daemon: "SQL Server",
  when: "All SQL Server services",
  reserved: [
    { port: 135, use: "MSDTC RPC endpoint mapper" },
    { port: 1431, use: "internal loopback connection" },
    { port: 1434, use: "dedicated admin connection" },
  ],
} as const;
const DATA_TARGET = PortablePath.make("/var/opt/mssql");
const SQLCMD = "/opt/mssql-tools18/bin/sqlcmd";
const MssqlFeatureConfig = Schema.Struct({});
const VERSIONS = ["2019", "2022"] as const;
const ARTIFACTS = {
  "2019": "mcr.microsoft.com/mssql/server:2019-latest",
  "2022": "mcr.microsoft.com/mssql/server:2022-latest",
} as const;
const AMD64_HOST_ARCHES = new Set(["x64", "amd64", "x86_64"]);
export const MSSQL_FEATURE_ID = "service-lando.mssql";

const DEFAULT_CREDS = {
  user: "sa",
  password: MSSQL_DEFAULT_PASSWORD,
  rootPassword: MSSQL_DEFAULT_PASSWORD,
} as const;

const sqlcmdToolingArgv = (port: number): readonly string[] => [
  SQLCMD,
  "-S",
  `localhost,${port}`,
  "-U",
  "sa",
  "-C",
];

const hostRunsMssqlWithoutEmulation = (arch: string): boolean => AMD64_HOST_ARCHES.has(arch);

const applyMssqlFeature = (ctx: ServiceFeatureContext): void => {
  const service = ctx.normalizedConfig;
  const { creds, port } = connectionFor(ctx);
  const environment = service.environment ?? {};

  ctx.setArtifact({ kind: "ref", ref: service.image ?? ARTIFACTS["2022"] });
  ctx.addEnv("ACCEPT_EULA", environment.ACCEPT_EULA ?? "Y");
  ctx.addEnv("MSSQL_PID", environment.MSSQL_PID ?? "Developer");
  addEnvRecord(ctx, {
    ...familyEnvFor("mssql", creds),
    ...landoDbEnvFor(creds, port),
    MSSQL_TCP_PORT: String(port),
  });
  ctx.addStorage({
    store: ctx.serviceStoreName("mssql-data"),
    target: DATA_TARGET,
    readOnly: false,
  });
  ctx.setHealthcheck(commandHealthcheck([...mssqlHealthcheck(port)], 30));

  applyAuthoredProcessFields(ctx);
};

export const mssqlServiceFeature: ServiceFeatureDefinition = {
  id: MSSQL_FEATURE_ID,
  schema: MssqlFeatureConfig,
  priority: 600,
  validateEffective: claimsCreds(MSSQL_FEATURE_ID),
  declareEndpoints: (ctx) =>
    Effect.sync(() => servicePortEndpoints(ctx, { port: connectionFor(ctx).port, protocol: "tcp" })),
  apply: serviceFeatureApply(MSSQL_FEATURE_ID, "mssql service feature failed to apply", applyMssqlFeature),
};

const mssqlToolingForConnection: NonNullable<ServiceType["toolingForConnection"]> = (name, connection) =>
  connection.family !== "mssql"
    ? {}
    : {
        sqlcmd: {
          service: name,
          cmd: [...sqlcmdToolingArgv(connection.port)],
          wrapper: true,
          env: { SQLCMDPASSWORD: connection.creds.password },
        },
      };

const selectPort = primaryPortSelector(MSSQL_LISTENER);
const makeMssqlServiceType = (id: string, image: string): ServiceType => ({
  id,
  name: "mssql",
  base: "lando",
  plannedPort: selectPort,
  extraArgsRemediation: IMAGE_DEFAULT_EXTRA_ARGS_REMEDIATION("MSSQL environment variables"),
  versions: VERSIONS,
  artifacts: ARTIFACTS,
  identity: {
    defaultUser: "mssql",
    homes: { mssql: "/home/mssql", root: "/root" },
    preparedHomes: ["mssql"],
  },
  schema: MssqlServiceConfig,
  toolingForConnection: mssqlToolingForConnection,
  resolve: (input) => {
    const arch = input.host?.arch ?? process.arch;
    if (
      input.capabilities !== undefined &&
      !hostRunsMssqlWithoutEmulation(arch) &&
      input.capabilities.architectureEmulation !== true
    ) {
      return Effect.fail(
        new ServiceTypeError({
          message: "Upstream SQL Server images are amd64-only.",
          issues: [
            {
              path: ["type"],
              message: "Upstream SQL Server images are amd64-only.",
              suggestion: "Use an amd64 host or a provider with architecture emulation.",
            },
          ],
          serviceType: id,
          remediation: "Use an amd64 host or a provider with architecture emulation.",
        }),
      );
    }

    const authoredEnv = input.service.environment ?? {};
    return serviceTypeResolve(id, "mssql service type failed to resolve", () => {
      const creds = resolveServiceCreds({
        family: "mssql",
        environment: authoredEnv,
        dataName: dataNameFor(input),
        defaults: DEFAULT_CREDS,
        ...(input.service.creds === undefined ? {} : { authored: input.service.creds }),
      });
      const port = selectPort(input.service);
      assertListenerConfig(input.service, MSSQL_LISTENER);
      return {
        base: "lando",
        connection: { family: "mssql", creds, port },
        normalizedConfig: {
          ...input.service,
          type: "mssql",
          image: input.service.image ?? image,
          creds,
          environment: {
            ...authoredEnv,
            ...familyEnvFor("mssql", creds),
          },
        },
        features: [
          {
            id: MSSQL_FEATURE_ID,
            config: {},
          },
        ],
        tooling: mssqlToolingForConnection(ServiceName.make(input.name), { family: "mssql", creds, port }),
      };
    });
  },
});

export const mssql2019ServiceType = makeMssqlServiceType("mssql:2019", ARTIFACTS["2019"]);
export const mssql2022ServiceType = makeMssqlServiceType("mssql:2022", ARTIFACTS["2022"]);
export const mssqlServiceType = makeMssqlServiceType("mssql", ARTIFACTS["2022"]);
