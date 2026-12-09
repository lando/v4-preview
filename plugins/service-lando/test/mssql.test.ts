import { describe, expect, test } from "bun:test";
import { CapabilityError } from "@lando/sdk/errors";
import { LandofileShape, type ProviderCapabilities, ProviderId, ServiceName } from "@lando/sdk/schema";
import { MssqlServiceConfig } from "@lando/sdk/schema/services/mssql";
import { MSSQL_DEFAULT_PASSWORD } from "@lando/sdk/secrets";
import type { ServiceType, ServiceTypeHostFacts } from "@lando/sdk/services";
import { Effect, Schema } from "effect";

import {
  MSSQL_FEATURE_ID,
  mssql2019ServiceType,
  mssql2022ServiceType,
  mssqlServiceFeature,
  mssqlServiceType,
} from "../src/services/mssql.ts";
import { composeServicePlan } from "./support/compose-harness.ts";
import { nativeListenPortSuite } from "./support/listen-port.ts";

nativeListenPortSuite({
  serviceType: mssqlServiceType,
  variable: "MSSQL_TCP_PORT",
  defaultPort: 1433,
  reservedPorts: [135, 1431, 1434],
});

const metadata = {
  resolvedAt: "2026-08-20T00:00:00Z",
  source: "/srv/apps/myapp/.lando.yml",
  runtime: 4 as const,
};

const featureOverrides = new Map([[MSSQL_FEATURE_ID, mssqlServiceFeature]]);

const SQLCMD = "/opt/mssql-tools18/bin/sqlcmd";
const hostFacts = (arch: string): ServiceTypeHostFacts => ({
  os: "linux",
  user: "lando",
  uid: "1000",
  gid: "1000",
  home: "/home/lando",
  arch,
});

const providerCapabilities = (architectureEmulation: boolean): ProviderCapabilities => ({
  artifactBuild: false,
  artifactPull: false,
  buildSecrets: false,
  buildSsh: false,
  multiServiceApply: true,
  serviceExec: true,
  serviceInit: true,
  serviceLogs: true,
  serviceLogSources: true,
  serviceHealth: "none",
  hostReachability: "none",
  sharedCrossAppNetwork: false,
  persistentStorage: true,
  bindMounts: true,
  bindMountPerformance: "native",
  copyMounts: false,
  copyOnWriteAppRoot: false,
  volumeSnapshot: "none",
  serviceFileCopy: "none",
  artifactExport: false,
  artifactImport: false,
  ephemeralMounts: false,
  hostPortPublish: "none",
  routeProvider: false,
  tlsCertificates: "none",
  rootless: true,
  projectUserMapping: "unsupported" as const,
  bindOwnership: "unknown" as const,
  privilegedServices: false,
  architectureEmulation,
  composeSpec: "none",
  providerExtensions: [],
});

const serviceConfig = (serviceDefinition: Record<string, unknown>) => {
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: "myapp",
    services: { database: serviceDefinition },
  });
  const service = landofile.services?.[ServiceName.make("database")];
  if (service === undefined) throw new Error("database service missing");
  return service;
};

const planMssqlService = async (serviceType: ServiceType, serviceDefinition: Record<string, unknown>) =>
  composeServicePlan({
    serviceType,
    service: serviceConfig(serviceDefinition),
    appRoot: "/srv/apps/myapp",
    appName: "myapp",
    serviceName: "database",
    metadata,
    host: hostFacts("x64"),
    featureOverrides,
  });

const resolveMssqlService = (
  serviceType: ServiceType,
  serviceDefinition: Record<string, unknown>,
  host: ServiceTypeHostFacts = hostFacts("x64"),
  capabilities?: ProviderCapabilities,
) =>
  Effect.runPromise(
    serviceType.resolve({
      name: "database",
      service: serviceConfig(serviceDefinition),
      appRoot: "/srv/apps/myapp",
      appName: "myapp",
      metadata,
      host,
      ...(capabilities === undefined
        ? {}
        : { placement: { provider: ProviderId.make("lando"), capabilities } }),
    }),
  );

describe("mssql dedicated admin connection port", () => {
  test.each([{ port: 1434 }, { port: 1434, environment: { MSSQL_TCP_PORT: "1434" } }])(
    "rejects SQL Server's admin port as the listener for %j",
    async (definition) => {
      await expect(planMssqlService(mssqlServiceType, { type: "mssql", ...definition })).rejects.toThrow(
        "reserves for its dedicated admin connection",
      );
      await expect(resolveMssqlService(mssqlServiceType, { type: "mssql", ...definition })).rejects.toThrow(
        "reserves for its dedicated admin connection",
      );
    },
  );
});

describe("mssql ServiceType", () => {
  for (const [id, image, serviceType] of [
    ["mssql:2019", "mcr.microsoft.com/mssql/server:2019-latest", mssql2019ServiceType],
    ["mssql:2022", "mcr.microsoft.com/mssql/server:2022-latest", mssql2022ServiceType],
    ["mssql", "mcr.microsoft.com/mssql/server:2022-latest", mssqlServiceType],
  ] as const) {
    describe(id, () => {
      test("plans the catalog defaults", async () => {
        const plan = await planMssqlService(serviceType, { type: id });
        const rootPassword = MSSQL_DEFAULT_PASSWORD;

        expect(serviceType.id).toBe(id);
        expect(serviceType.base).toBe("lando");
        expect(serviceType.schema).toBe(MssqlServiceConfig);
        expect(plan.type).toBe("mssql");
        expect(plan.artifact).toEqual({ kind: "ref", ref: image });
        expect(plan.endpoints).toEqual([
          { kind: "internal", port: 1433, protocol: "tcp", name: "database", primary: true },
        ]);
        const volumes = plan.mounts.filter((mount) => mount.type === "volume");
        expect(volumes).toHaveLength(1);
        expect(volumes[0]?.store).toBe("lando-myapp--database--mssql-data");
        expect(String(volumes[0]?.target)).toBe("/var/opt/mssql");
        expect(volumes[0]?.readOnly).toBe(false);
        expect(plan.environment).toMatchObject({
          ACCEPT_EULA: "Y",
          MSSQL_PID: "Developer",
          SA_PASSWORD: rootPassword,
        });
        expect(plan.environment.MSSQL_SA_PASSWORD).toBe(rootPassword);
        expect(plan.environment.SQLCMDPASSWORD).toBe(rootPassword);
        expect(plan.environment.LANDO_DB_USER).toBe("sa");
        expect(plan.environment.LANDO_DB_PASSWORD).toBe(rootPassword);
        expect(plan.environment.LANDO_DB_NAME).toBe("myapp");
        expect(plan.environment.LANDO_DB_ROOT_PASSWORD).toBe(rootPassword);
        expect(plan.healthcheck).toMatchObject({
          kind: "command",
          intervalSeconds: 10,
          timeoutSeconds: 5,
          retries: 5,
          startPeriodSeconds: 30,
        });
        expect(plan.healthcheck?.command).not.toContain(rootPassword);
        expect(plan.healthcheck?.command).toContain("master");
      });

      test("resolves default creds and sqlcmd tooling as literal argv", async () => {
        const resolution = await resolveMssqlService(serviceType, { type: id });
        const rootPassword = MSSQL_DEFAULT_PASSWORD;

        expect(resolution.normalizedConfig.creds).toEqual({
          user: "sa",
          password: rootPassword,
          database: "myapp",
          rootPassword,
        });
        expect(resolution.tooling).toEqual({
          sqlcmd: {
            wrapper: true,
            service: "database",
            cmd: [SQLCMD, "-S", "localhost,1433", "-U", "sa", "-C"],
            env: { SQLCMDPASSWORD: rootPassword },
          },
        });
        expect(resolution.normalizedConfig.environment?.LANDO_DB_USER).toBeUndefined();
        expect(resolution.normalizedConfig.environment?.LANDO_DB_PASSWORD).toBeUndefined();
        expect(resolution.normalizedConfig.environment?.LANDO_DB_NAME).toBeUndefined();
        expect(resolution.normalizedConfig.environment?.LANDO_DB_ROOT_PASSWORD).toBeUndefined();
      });

      test("authored creds win over defaults", async () => {
        const creds = {
          user: "sa",
          password: "pa'ss; rm -rf /",
          database: "appdb",
          rootPassword: "pa'ss; rm -rf /",
        };
        const plan = await planMssqlService(serviceType, { type: id, creds });
        const resolution = await resolveMssqlService(serviceType, { type: id, creds });

        expect(plan.environment.SA_PASSWORD).toBe(creds.rootPassword);
        expect(plan.environment.LANDO_DB_USER).toBe(creds.user);
        expect(plan.environment.LANDO_DB_PASSWORD).toBe(creds.password);
        expect(plan.environment.LANDO_DB_NAME).toBe(creds.database);
        expect(plan.environment.LANDO_DB_ROOT_PASSWORD).toBe(creds.rootPassword);
        expect(resolution.normalizedConfig.creds).toEqual(creds);
        expect(resolution.tooling?.sqlcmd).toEqual({
          wrapper: true,
          service: "database",
          cmd: [SQLCMD, "-S", "localhost,1433", "-U", "sa", "-C"],
          env: { SQLCMDPASSWORD: creds.rootPassword },
        });
        expect(plan.healthcheck?.command).not.toContain(creds.rootPassword);
        expect(plan.healthcheck?.command?.at(-1)).toBe("SET NOCOUNT ON; SELECT 1;");
      });

      test("SA_PASSWORD environment drives sqlcmd tooling and healthcheck", async () => {
        const saPassword = "Env!sa-password-123";
        const plan = await planMssqlService(serviceType, {
          type: id,
          environment: { SA_PASSWORD: saPassword },
        });
        const resolution = await resolveMssqlService(serviceType, {
          type: id,
          environment: { SA_PASSWORD: saPassword },
        });

        expect(plan.environment.SA_PASSWORD).toBe(saPassword);
        expect(resolution.normalizedConfig.creds?.rootPassword).toBe(saPassword);
        expect(resolution.tooling?.sqlcmd).toEqual({
          wrapper: true,
          service: "database",
          cmd: [SQLCMD, "-S", "localhost,1433", "-U", "sa", "-C"],
          env: { SQLCMDPASSWORD: saPassword },
        });
        expect(plan.healthcheck?.command).not.toContain(saPassword);
        expect(plan.healthcheck?.command).toContain("-b");
      });

      test("authored environment overrides MSSQL_PID", async () => {
        const plan = await planMssqlService(serviceType, {
          type: id,
          environment: { MSSQL_PID: "Express" },
        });

        expect(plan.environment).toMatchObject({
          ACCEPT_EULA: "Y",
          MSSQL_PID: "Express",
        });
      });

      test("preserves authored runtime overrides", async () => {
        const plan = await planMssqlService(serviceType, {
          type: id,
          image: "mcr.microsoft.com/mssql/server:custom",
          port: 14333,
          command: ["/opt/mssql/bin/sqlservr"],
          user: "1000:1000",
        });

        expect(plan.artifact).toEqual({ kind: "ref", ref: "mcr.microsoft.com/mssql/server:custom" });
        expect(plan.endpoints).toEqual([
          { kind: "internal", port: 14333, protocol: "tcp", name: "database", primary: true },
        ]);
        expect(plan.command).toEqual(["/opt/mssql/bin/sqlservr"]);
        expect(plan.user).toBe("1000:1000");
      });
      test("keeps the stock process for the planner-stamped catalog image", async () => {
        const plan = await planMssqlService(serviceType, { type: id, image, port: 14333 });
        expect(plan.command).toBeUndefined();
        expect(plan.healthcheck?.command).toContain("localhost,14333");
      });
      test.each([
        { image: "acme/mssql:custom" },
        { build: { context: "." } },
        { entrypoint: ["custom-init"] },
      ])("leaves startup ownership to authored %j", async (config) => {
        const plan = await planMssqlService(serviceType, { type: id, ...config });
        expect(plan.command).toBeUndefined();
      });
      test("leaves an authored command untouched on a catalog image", async () => {
        const plan = await planMssqlService(serviceType, { type: id, command: ["custom-server"] });
        expect(plan.command).toEqual(["custom-server"]);
      });
    });
  }

  test("declares supported versions and artifacts", () => {
    expect(mssqlServiceType.versions).toEqual(["2019", "2022"]);
    expect(mssqlServiceType.artifacts).toEqual({
      "2019": "mcr.microsoft.com/mssql/server:2019-latest",
      "2022": "mcr.microsoft.com/mssql/server:2022-latest",
    });
  });

  test("x64 host.arch succeeds without emulation", async () => {
    const resolution = await resolveMssqlService(mssqlServiceType, { type: "mssql" }, hostFacts("x64"));
    expect(resolution.base).toBe("lando");
  });

  test("amd64 host.arch succeeds without emulation", async () => {
    const resolution = await resolveMssqlService(mssqlServiceType, { type: "mssql" }, hostFacts("amd64"));
    expect(resolution.base).toBe("lando");
  });

  test("x86_64 host.arch succeeds without emulation", async () => {
    const resolution = await resolveMssqlService(mssqlServiceType, { type: "mssql" }, hostFacts("x86_64"));
    expect(resolution.base).toBe("lando");
  });

  test("arm64 succeeds when architectureEmulation is true", async () => {
    const resolution = await resolveMssqlService(
      mssqlServiceType,
      { type: "mssql" },
      hostFacts("arm64"),
      providerCapabilities(true),
    );
    expect(resolution.base).toBe("lando");
  });

  test("arm64 without capabilities defers the emulation check", async () => {
    const result = await Effect.runPromise(
      mssqlServiceType
        .resolve({
          name: "database",
          service: serviceConfig({ type: "mssql" }),
          appRoot: "/srv/apps/myapp",
          appName: "myapp",
          metadata,
          host: hostFacts("arm64"),
        })
        .pipe(Effect.result),
    );

    expect(result._tag).toBe("Success");
    if (result._tag !== "Success") throw new Error("expected provider-free resolution to succeed");
    expect(result.success.tooling?.sqlcmd?.cmd).toEqual([SQLCMD, "-S", "localhost,1433", "-U", "sa", "-C"]);
  });

  test("arm64 with architectureEmulation false refuses the missing capability", async () => {
    const result = await Effect.runPromise(
      mssqlServiceType
        .resolve({
          name: "database",
          service: serviceConfig({ type: "mssql" }),
          appRoot: "/srv/apps/myapp",
          appName: "myapp",
          metadata,
          host: hostFacts("arm64"),
          placement: { provider: ProviderId.make("lando"), capabilities: providerCapabilities(false) },
        })
        .pipe(Effect.result),
    );

    expect(result._tag).toBe("Failure");
    if (result._tag !== "Failure") throw new Error("expected arm64 without emulation to fail");
    expect(result.failure).toBeInstanceOf(CapabilityError);
    expect(result.failure).toMatchObject({
      message: "Upstream SQL Server images are amd64-only.",
      service: "database",
      key: "type",
      capability: "architectureEmulation",
      providerId: "lando",
      remediation: "Use an amd64 host or a provider with architecture emulation.",
    });
  });

  test("a password-only creds block keeps the default database and mirrors the admin password", async () => {
    const plan = await planMssqlService(mssqlServiceType, {
      type: "mssql",
      creds: { password: "Hunter22!" },
    });

    expect(plan.environment).toMatchObject({
      MSSQL_SA_PASSWORD: "Hunter22!",
      SA_PASSWORD: "Hunter22!",
    });
    const resolution = await resolveMssqlService(mssqlServiceType, {
      type: "mssql",
      creds: { password: "Hunter22!" },
    });
    expect(resolution.connection?.creds).toMatchObject({
      user: "sa",
      password: "Hunter22!",
      rootPassword: "Hunter22!",
      database: "myapp",
    });
  });
});
