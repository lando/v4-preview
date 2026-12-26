import { describe, expect, test } from "bun:test";
import { mysqlFamilyToolArgv, mysqlFamilyToolShellWord } from "@lando/sdk/database-creds";
import { LandofileShape, PortablePath, ServiceName } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";

import {
  MARIADB_CONFIG_TARGET,
  MARIADB_FEATURE_ID,
  mariadbServiceFeature,
  mariadbServiceType,
} from "../src/services/mariadb.ts";
import { composeServicePlan } from "./support/compose-harness.ts";
import { nativeListenPortSuite } from "./support/listen-port.ts";

nativeListenPortSuite({
  serviceType: mariadbServiceType,
  variable: "MYSQL_TCP_PORT",
  defaultPort: 3306,
  startupCommand: "sh",
});

const metadata = {
  resolvedAt: "2026-05-18T08:00:00Z",
  source: "/srv/apps/myapp/.lando.yml",
  runtime: 4 as const,
};

const featureOverrides = new Map([[MARIADB_FEATURE_ID, mariadbServiceFeature]]);

const authoredCreds = {
  user: "appuser",
  password: "app-secret",
  database: "appdb",
  rootPassword: "root-secret",
} as const;

const serviceConfig = (serviceDefinition: Record<string, unknown>) => {
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: "myapp",
    services: { db: serviceDefinition },
  });
  const service = landofile.services?.[ServiceName.make("db")];
  if (service === undefined) throw new Error("db service missing");
  return service;
};

const planMariadb = (serviceDefinition: Record<string, unknown>) =>
  composeServicePlan({
    serviceType: mariadbServiceType,
    service: serviceConfig(serviceDefinition),
    appRoot: "/srv/apps/myapp",
    appName: "myapp",
    serviceName: "db",
    metadata,
    featureOverrides,
  });

const resolveMariadb = (serviceDefinition: Record<string, unknown>) =>
  Effect.runPromise(
    mariadbServiceType.resolve({
      name: "db",
      service: serviceConfig(serviceDefinition),
      appRoot: "/srv/apps/myapp",
      appName: "myapp",
      metadata,
    }),
  );

describe("mariadb ServiceType", () => {
  test("plans a default MariaDB service with both MARIADB_* and MYSQL_* env aliases", async () => {
    const plan = await planMariadb({ type: "mariadb" });

    expect(plan.type).toBe("mariadb");
    expect(plan.artifact).toEqual({ kind: "ref", ref: "mariadb:11.4" });
    expect(plan.environment.MARIADB_AUTO_UPGRADE).toBe("1");
    expect(plan.environment.MARIADB_USER).toBe("lando");
    expect(plan.environment.MARIADB_PASSWORD).toBe("lando");
    expect(plan.environment.MARIADB_DATABASE).toBe("myapp");
    expect(plan.environment.MARIADB_ROOT_PASSWORD).toBe("lando");
    expect(plan.environment.MYSQL_USER).toBe(plan.environment.MARIADB_USER);
    expect(plan.environment.MYSQL_PASSWORD).toBe(plan.environment.MARIADB_PASSWORD);
    expect(plan.environment.MYSQL_DATABASE).toBe(plan.environment.MARIADB_DATABASE);
    expect(plan.environment.MYSQL_ROOT_PASSWORD).toBe(plan.environment.MARIADB_ROOT_PASSWORD);
    const volumes = plan.mounts.filter((mount) => mount.type === "volume");
    expect(volumes).toHaveLength(1);
    expect(volumes[0]?.store).toBe("lando-myapp--db--mariadb-data");
    expect(String(volumes[0]?.target)).toBe("/var/lib/mysql");
    expect(plan.endpoints).toEqual([
      { kind: "internal", port: 3306, protocol: "tcp", name: "db", primary: true },
    ]);
  });

  test("writes matching MARIADB_* and MYSQL_* when creds are authored", async () => {
    // Given
    const definition = { type: "mariadb", creds: authoredCreds };

    // When
    const plan = await planMariadb(definition);

    // Then
    expect(plan.environment.MARIADB_USER).toBe(authoredCreds.user);
    expect(plan.environment.MARIADB_PASSWORD).toBe(authoredCreds.password);
    expect(plan.environment.MARIADB_DATABASE).toBe(authoredCreds.database);
    expect(plan.environment.MARIADB_ROOT_PASSWORD).toBe(authoredCreds.rootPassword);
    expect(plan.environment.MYSQL_USER).toBe(authoredCreds.user);
    expect(plan.environment.MYSQL_PASSWORD).toBe(authoredCreds.password);
    expect(plan.environment.MYSQL_DATABASE).toBe(authoredCreds.database);
    expect(plan.environment.MYSQL_ROOT_PASSWORD).toBe(authoredCreds.rootPassword);
  });

  test("writes matching LANDO_DB_* on the plan when creds are authored", async () => {
    // Given
    const definition = { type: "mariadb", creds: authoredCreds };

    // When
    const plan = await planMariadb(definition);

    // Then
    expect(plan.environment.LANDO_DB_USER).toBe(authoredCreds.user);
    expect(plan.environment.LANDO_DB_PASSWORD).toBe(authoredCreds.password);
    expect(plan.environment.LANDO_DB_NAME).toBe(authoredCreds.database);
    expect(plan.environment.LANDO_DB_ROOT_PASSWORD).toBe(authoredCreds.rootPassword);
  });

  test("resolves authored creds onto normalizedConfig.creds", async () => {
    // Given
    const definition = { type: "mariadb", creds: authoredCreds };

    // When
    const resolution = await resolveMariadb(definition);

    // Then
    expect(resolution.normalizedConfig.creds).toEqual(authoredCreds);
  });

  test("keeps LANDO_DB_* out of resolve().normalizedConfig.environment", async () => {
    // Given
    const definition = { type: "mariadb", creds: authoredCreds };

    // When
    const resolution = await resolveMariadb(definition);

    // Then
    expect(resolution.normalizedConfig.environment?.LANDO_DB_USER).toBeUndefined();
    expect(resolution.normalizedConfig.environment?.LANDO_DB_PASSWORD).toBeUndefined();
    expect(resolution.normalizedConfig.environment?.LANDO_DB_NAME).toBeUndefined();
    expect(resolution.normalizedConfig.environment?.LANDO_DB_ROOT_PASSWORD).toBeUndefined();
  });

  test("omitted creds stay lando/lando/appName plus generated root", async () => {
    // Given
    const definition = { type: "mariadb" };
    // When
    const resolution = await resolveMariadb(definition);

    // Then
    expect(resolution.normalizedConfig.creds).toEqual({
      user: "lando",
      password: "lando",
      database: "myapp",
      rootPassword: "lando",
    });
  });

  test("treats user as the container user and not MARIADB_USER", async () => {
    // Given
    const definition = { type: "mariadb", user: "uid" };

    // When
    const plan = await planMariadb(definition);

    // Then
    expect(plan.user).toBe("uid");
    expect(plan.environment.MARIADB_USER).toBe("lando");
    expect(plan.environment.MYSQL_USER).toBe("lando");
  });

  test("resolves mariadb tooling as literal argv with MYSQL_PWD", async () => {
    // Given
    const definition = { type: "mariadb", creds: authoredCreds };

    // When
    const resolution = await resolveMariadb(definition);

    // Then
    expect(resolution.tooling?.mariadb).toEqual({
      wrapper: true,
      description: "Open the MariaDB client for this service.",
      dir: PortablePath.make("/"),
      service: "db",
      cmd: mysqlFamilyToolArgv("mariadb", "client", [
        "-h",
        "127.0.0.1",
        "-P",
        "3306",
        "-u",
        authoredCreds.user,
        "--skip-ssl-verify-server-cert",
        "--default-character-set=utf8mb4",
        authoredCreds.database,
      ]),
      env: { MYSQL_PWD: authoredCreds.password },
    });
  });

  test("plans an admin-tool ping healthcheck that authenticates the app user", async () => {
    // Given
    const definition = { type: "mariadb" };

    // When
    const plan = await planMariadb(definition);

    // Then
    expect(plan.healthcheck).toEqual({
      kind: "command",
      command: [
        "sh",
        "-c",
        `MYSQL_PWD="$MYSQL_PASSWORD" exec ${mysqlFamilyToolShellWord("mariadb", "admin")} ping -h 127.0.0.1 -P "$1" -u "$MYSQL_USER" --skip-ssl-verify-server-cert --default-character-set=utf8mb4 --silent`,
        "mariadb-healthcheck",
        "3306",
      ],
      intervalSeconds: 10,
      timeoutSeconds: 5,
      retries: 5,
      startPeriodSeconds: 60,
    });
  });

  test("mounts configFiles.server read-only and pins the default port without changing entrypoint", async () => {
    // Given
    const baseline = await planMariadb({ type: "mariadb" });
    const definition = { type: "mariadb", configFiles: { server: "config/my.cnf" } };

    // When
    const plan = await planMariadb(definition);

    // Then
    expect(plan.mounts.filter((mount) => mount.type !== "volume")).toEqual([
      {
        origin: "service",
        type: "bind",
        source: "/srv/apps/myapp/config/my.cnf",
        relativeTo: "app",
        target: MARIADB_CONFIG_TARGET,
        readOnly: true,
        realization: "passthrough",
      },
    ]);
    expect(String(MARIADB_CONFIG_TARGET)).toBe("/etc/mysql/conf.d/99-lando.cnf");
    expect(plan.command?.slice(-2)).toEqual(["lando-mariadb", "--port=3306"]);
    expect(plan.entrypoint).toEqual(baseline.entrypoint);
  });

  test("omits the server config mount when configFiles.server is absent", async () => {
    // Given
    const definition = { type: "mariadb" };

    // When
    const plan = await planMariadb(definition);

    // Then
    expect(plan.mounts.filter((mount) => mount.type !== "volume")).toEqual([]);
    expect(plan.entrypoint).toBeUndefined();
  });

  test.each([{ port: 4306 }, { port: 4306, environment: { MYSQL_TCP_PORT: "4306" } }])(
    "passes the planned port on argv with a mounted option file for %j",
    async (definition) => {
      const plan = await planMariadb({
        type: "mariadb",
        ...definition,
        configFiles: { server: "config/my.cnf" },
      });
      expect(plan.command?.slice(-2)).toEqual(["lando-mariadb", "--port=4306"]);
    },
  );

  test.each(["command", "entrypoint"] as const)(
    "mounts configFiles.server with an authored %s",
    async (field) => {
      const plan = await planMariadb({
        type: "mariadb",
        port: 4306,
        [field]: ["custom-server"],
        configFiles: { server: "config/my.cnf" },
      });
      expect(plan[field]).toEqual(["custom-server"]);
      if (field === "entrypoint") expect(plan.command).toBeUndefined();
      expect(plan.mounts).toContainEqual(expect.objectContaining({ target: MARIADB_CONFIG_TARGET }));
    },
  );

  test("pins the port without the guard on a non-official image with configFiles.server", async () => {
    const plan = await planMariadb({
      type: "mariadb",
      image: "myorg/mariadb",
      port: 4306,
      configFiles: { server: "config/my.cnf" },
    });
    expect(plan.command).toEqual(["mariadbd", "--port=4306"]);
    expect(plan.mounts).toContainEqual(expect.objectContaining({ target: MARIADB_CONFIG_TARGET }));
  });

  test.each([
    ["./my.cnf", "/srv/apps/myapp/my.cnf", "app"],
    ["/etc/my.cnf", "/etc/my.cnf", undefined],
  ] as const)(
    "plans configFiles.server %s with lexical app relativity",
    async (server, source, relativeTo) => {
      // Given a server config source in a MariaDB service.
      const definition = { type: "mariadb", configFiles: { server } };
      // When service features are finalized into the plan.
      const plan = await planMariadb(definition);
      // Then only app-relative sources carry the marker used by scratch isolation.
      expect(plan.mounts.find((mount) => mount.target === MARIADB_CONFIG_TARGET)).toEqual({
        type: "bind",
        origin: "service",
        source,
        target: MARIADB_CONFIG_TARGET,
        readOnly: true,
        realization: "passthrough",
        ...(relativeTo === undefined ? {} : { relativeTo }),
      });
    },
  );

  test("a password-only creds block keeps the default user and database", async () => {
    const plan = await planMariadb({ type: "mariadb", creds: { password: "hunter2" } });
    const environment = plan.environment ?? {};

    expect(environment.MARIADB_USER).toBe("lando");
    expect(environment.MARIADB_PASSWORD).toBe("hunter2");
    expect(environment.MARIADB_DATABASE).toBe("myapp");
  });
});
