import { describe, expect, test } from "bun:test";
import { LandofileShape, PortablePath, ServiceName } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";

import {
  MYSQL_CONFIG_TARGET,
  MYSQL_FEATURE_ID,
  MYSQL_IMAGE_SOCKET,
  mysqlServiceFeature,
  mysqlServiceType,
} from "../src/services/mysql.ts";
import { composeServicePlan } from "./support/compose-harness.ts";
import { nativeListenPortSuite } from "./support/listen-port.ts";
import { CHECKED_MYSQLD_LAUNCHER, planMysqlApp } from "./support/mysql-planner.ts";

nativeListenPortSuite({
  serviceType: mysqlServiceType,
  variable: "MYSQL_TCP_PORT",
  defaultPort: 3306,
  optionFileLauncher: CHECKED_MYSQLD_LAUNCHER,
  idleCommand: ["mysqld", `--socket=${MYSQL_IMAGE_SOCKET}`, "--skip-log-bin"],
  reservedPorts: [33060],
});

const metadata = {
  resolvedAt: "2026-05-18T08:00:00Z",
  source: "/srv/apps/myapp/.lando.yml",
  runtime: 4 as const,
};

const featureOverrides = new Map([[MYSQL_FEATURE_ID, mysqlServiceFeature]]);

const serviceConfig = (serviceDefinition: Record<string, unknown>) => {
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: "myapp",
    services: { db: serviceDefinition },
  });
  const service = landofile.services?.[ServiceName.make("db")];
  if (service === undefined) throw new Error("db service missing");
  return service;
};

const planMysqlService = (serviceDefinition: Record<string, unknown>) =>
  composeServicePlan({
    serviceType: mysqlServiceType,
    service: serviceConfig(serviceDefinition),
    appRoot: "/srv/apps/myapp",
    appName: "myapp",
    serviceName: "db",
    metadata,
    featureOverrides,
  });

const resolveMysqlService = (serviceDefinition: Record<string, unknown>) =>
  Effect.runPromise(
    mysqlServiceType.resolve({
      name: "db",
      service: serviceConfig(serviceDefinition),
      appRoot: "/srv/apps/myapp",
      appName: "myapp",
      metadata,
    }),
  );

describe("mysql ServiceType", () => {
  test("plans a default MySQL service with creds env and service-scoped storage", async () => {
    const plan = await planMysqlService({ type: "mysql" });

    expect(plan.type).toBe("mysql");
    expect(plan.artifact).toEqual({ kind: "ref", ref: "mysql:8.0" });
    expect(plan.environment).toMatchObject({
      MYSQL_USER: "lando",
      MYSQL_PASSWORD: "lando",
      MYSQL_DATABASE: "myapp",
    });
    expect(plan.environment.MYSQL_ROOT_PASSWORD).toBe("lando");
    const volumes = plan.mounts.filter((mount) => mount.type === "volume");
    expect(volumes).toHaveLength(1);
    expect(volumes[0]?.store).toBe("lando-myapp--db--mysql-data");
    expect(String(volumes[0]?.target)).toBe("/var/lib/mysql");
    expect(plan.endpoints).toEqual([
      { kind: "internal", port: 3306, protocol: "tcp", name: "db", primary: true },
    ]);
  });

  test("propagates MySQL overrides (image, creds, port, env) and keeps user as plan.user", async () => {
    const plan = await planMysqlService({
      type: "mysql",
      image: "mysql:8.4",
      user: "uid",
      port: 13306,
      creds: { user: "appuser", password: "secret", database: "appdb" },
      environment: { MYSQL_PASSWORD: "secret" },
    });

    expect(plan.artifact).toEqual({ kind: "ref", ref: "mysql:8.4" });
    expect(plan.user).toBe("uid");
    expect(plan.environment).toMatchObject({
      MYSQL_USER: "appuser",
      MYSQL_PASSWORD: "secret",
      MYSQL_DATABASE: "appdb",
    });
    expect(plan.environment.MYSQL_USER).not.toBe("uid");
    expect(plan.endpoints).toEqual([
      { kind: "internal", port: 13306, protocol: "tcp", name: "db", primary: true },
    ]);
  });

  test("S1 authored creds win for MYSQL_* and LANDO_DB_* without putting LANDO_DB_* on resolve env", async () => {
    const creds = { user: "alice", password: "s3cret", database: "appdb", rootPassword: "rootpw" };
    const plan = await planMysqlService({ type: "mysql", creds });
    const resolution = await resolveMysqlService({ type: "mysql", creds });

    expect(plan.environment).toMatchObject({
      MYSQL_USER: "alice",
      MYSQL_PASSWORD: "s3cret",
      MYSQL_DATABASE: "appdb",
      MYSQL_ROOT_PASSWORD: "rootpw",
      LANDO_DB_USER: "alice",
      LANDO_DB_PASSWORD: "s3cret",
      LANDO_DB_NAME: "appdb",
      LANDO_DB_ROOT_PASSWORD: "rootpw",
    });
    expect(resolution.normalizedConfig.creds).toEqual(creds);
    expect(resolution.normalizedConfig.environment?.LANDO_DB_USER).toBeUndefined();
    expect(resolution.normalizedConfig.environment?.LANDO_DB_PASSWORD).toBeUndefined();
    expect(resolution.normalizedConfig.environment?.LANDO_DB_NAME).toBeUndefined();
    expect(resolution.normalizedConfig.environment?.LANDO_DB_ROOT_PASSWORD).toBeUndefined();
  });

  test("S2 container user stays plan.user while MYSQL_USER comes from environment", async () => {
    const plan = await planMysqlService({
      type: "mysql",
      user: "uid",
      environment: { MYSQL_USER: "alice" },
    });

    expect(plan.environment.MYSQL_USER).toBe("alice");
    expect(plan.user).toBe("uid");
    expect(plan.environment.LANDO_DB_USER).toBe("alice");
  });

  test("S3 omitted creds still use default MYSQL_* values", async () => {
    const plan = await planMysqlService({ type: "mysql" });

    expect(plan.environment.MYSQL_USER).toBe("lando");
    expect(plan.environment.MYSQL_PASSWORD).toBe("lando");
    expect(plan.environment.MYSQL_DATABASE).toBe("myapp");
    expect(plan.environment.MYSQL_ROOT_PASSWORD).toBe("lando");
  });

  test("S5 resolve tooling.mysql uses MYSQL_PWD and keeps the password off argv", async () => {
    const creds = { user: "alice", password: "s3cret", database: "appdb", rootPassword: "rootpw" };
    const resolution = await resolveMysqlService({ type: "mysql", creds });

    expect(resolution.tooling?.mysql).toEqual({
      wrapper: true,
      description: "Open the MySQL client for this service.",
      dir: PortablePath.make("/"),
      service: "db",
      cmd: [
        "mysql",
        "-h",
        "127.0.0.1",
        "-P",
        "3306",
        "-u",
        "alice",
        "--default-character-set=utf8mb4",
        "appdb",
      ],
      env: { MYSQL_PWD: "s3cret" },
    });
    expect(resolution.tooling?.mysql?.cmd).not.toContain("s3cret");
  });

  test("S6 plans a mysqladmin ping healthcheck that authenticates the app user", async () => {
    const plan = await planMysqlService({ type: "mysql" });

    expect(plan.healthcheck).toEqual({
      kind: "command",
      command: [
        "sh",
        "-c",
        'MYSQL_PWD="$MYSQL_PASSWORD" exec mysqladmin ping -h 127.0.0.1 -P "$1" -u "$MYSQL_USER" --default-character-set=utf8mb4 --silent',
        "mysql-healthcheck",
        "3306",
      ],
      intervalSeconds: 10,
      timeoutSeconds: 5,
      retries: 5,
      startPeriodSeconds: 60,
    });
  });

  test("mounts configFiles.server read-only and leaves its server flags, including binary logging, to the file", async () => {
    const baseline = await planMysqlService({ type: "mysql" });
    const plan = await planMysqlService({
      type: "mysql",
      configFiles: { server: "config/my.cnf" },
    });

    expect(plan.mounts.filter((mount) => mount.type !== "volume")).toEqual([
      {
        origin: "service",
        type: "bind",
        source: "/srv/apps/myapp/config/my.cnf",
        relativeTo: "app",
        target: MYSQL_CONFIG_TARGET,
        readOnly: true,
        realization: "passthrough",
      },
    ]);
    expect(String(MYSQL_CONFIG_TARGET)).toBe("/etc/mysql/my.cnf");
    expect(plan.command).toEqual([...CHECKED_MYSQLD_LAUNCHER, "--port=3306"]);
    expect(plan.entrypoint).toEqual(baseline.entrypoint);
  });

  test("checks configFiles.server options first on any official tag, but not on a custom image", async () => {
    const configFiles = { server: "config/my.cnf" };
    const pinned = await planMysqlService({ type: "mysql", image: "mysql:8.0.36", configFiles });
    const custom = await planMysqlService({ type: "mysql", image: "example/mysql:8", configFiles });

    expect(pinned.command).toEqual([...CHECKED_MYSQLD_LAUNCHER, "--port=3306"]);
    expect(custom.command).toEqual(["mysqld", "--port=3306"]);
  });

  test("omits the server config mount when configFiles.server is absent", async () => {
    const plan = await planMysqlService({ type: "mysql" });

    expect(plan.mounts.filter((mount) => mount.type !== "volume")).toEqual([]);
    expect(plan.command).toEqual(["mysqld", "--socket=/var/run/mysqld/mysqld.sock", "--skip-log-bin"]);
    expect(plan.entrypoint).toBeUndefined();
  });

  test("leaves binary logging flags to configFiles.server and lets later extraArgs override the default", async () => {
    const db = ServiceName.make("db");
    const defaultPlan = await planMysqlApp({ [db]: { type: "mysql:8.4" } });
    expect(defaultPlan.services[db]?.command).toEqual([
      "mysqld",
      `--socket=${MYSQL_IMAGE_SOCKET}`,
      "--skip-log-bin",
    ]);

    const extraArgsPlan = await planMysqlApp({
      [db]: { type: "mysql", extraArgs: ["--log-bin"] },
    });
    expect(extraArgsPlan.services[db]?.command).toEqual([
      ...CHECKED_MYSQLD_LAUNCHER,
      "--port=3306",
      `--socket=${MYSQL_IMAGE_SOCKET}`,
      "--skip-log-bin",
      "--log-bin",
    ]);
  });

  test("a password-only creds block keeps the default user and database", async () => {
    const plan = await planMysqlService({ type: "mysql", creds: { password: "hunter2" } });

    expect(plan.environment).toMatchObject({
      MYSQL_USER: "lando",
      MYSQL_PASSWORD: "hunter2",
      MYSQL_DATABASE: "myapp",
    });
  });
});
