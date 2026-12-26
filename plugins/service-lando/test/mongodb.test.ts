import { describe, expect, test } from "bun:test";
import { LandofileShape, PortablePath, ServiceName } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";

import {
  MONGODB_CONFIG_TARGET,
  MONGODB_FEATURE_ID,
  mongodbServiceFeature,
  mongodbServiceType,
} from "../src/services/mongodb.ts";
import { composeServicePlan } from "./support/compose-harness.ts";
import { firstEndpointPort } from "./support/endpoint.ts";

const metadata = {
  resolvedAt: "2026-05-28T00:00:00Z",
  source: "/srv/apps/myapp/.lando.yml",
  runtime: 4 as const,
};

const featureOverrides = new Map([[MONGODB_FEATURE_ID, mongodbServiceFeature]]);

const mongodbService = (definition: Record<string, unknown>) => {
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: "myapp",
    services: { db: definition },
  });
  const service = landofile.services?.[ServiceName.make("db")];
  if (service === undefined) throw new Error("db service missing");
  return service;
};

const planMongodb = (definition: Record<string, unknown>, appName = "myapp") =>
  composeServicePlan({
    serviceType: mongodbServiceType,
    service: mongodbService(definition),
    appRoot: `/srv/apps/${appName}`,
    appName,
    serviceName: "db",
    metadata,
    featureOverrides,
  });

const resolveMongodb = (definition: Record<string, unknown>, appName = "myapp") =>
  Effect.runPromise(
    mongodbServiceType.resolve({
      name: "db",
      service: mongodbService(definition),
      appRoot: `/srv/apps/${appName}`,
      appName,
      metadata,
    }),
  );

describe("mongodb ServiceType", () => {
  test("makes the authored port beat the mounted mongod config", async () => {
    const plan = await planMongodb({
      type: "mongodb",
      port: 47017,
      configFiles: { server: "config/mongod.conf" },
    });
    expect(plan.command).toEqual(["mongod", "--config", "/etc/lando/mongod.conf", "--port", "47017"]);
  });

  test("does not append daemon flags to an authored entrypoint", async () => {
    const plan = await planMongodb({
      type: "mongodb",
      port: 47017,
      entrypoint: ["custom-start"],
      configFiles: { server: "config/mongod.conf" },
    });
    expect(plan.entrypoint).toEqual(["custom-start"]);
    expect(plan.command).toBeUndefined();
  });

  test("sets launcher listener authority when an authored command replaces the Lando port launcher", async () => {
    const plan = await planMongodb({
      type: "mongodb",
      port: 47017,
      command: ["mongod", "--auth"],
    });
    expect(plan.listenerAuthority).toMatchObject({
      owner: "launcher",
      daemon: "MongoDB",
      setting: "--port 47017",
      port: 47017,
    });
  });

  test("sets launcher listener authority when an authored entrypoint replaces the Lando port launcher", async () => {
    const plan = await planMongodb({
      type: "mongodb",
      port: 47017,
      entrypoint: ["custom-start"],
    });
    expect(plan.listenerAuthority).toMatchObject({
      owner: "launcher",
      daemon: "MongoDB",
      setting: "--port 47017",
      port: 47017,
    });
  });

  test("omits listener authority when Lando owns the mongod launcher", async () => {
    const plan = await planMongodb({ type: "mongodb", port: 47017 });
    expect(plan.listenerAuthority).toBeUndefined();
  });

  test("omits listener authority when neither port nor config needs a Lando launcher", async () => {
    const plan = await planMongodb({
      type: "mongodb",
      command: ["mongod", "--auth"],
    });
    expect(plan.listenerAuthority).toBeUndefined();
  });

  test("plans a default MongoDB service with persistent data volume and credentials", async () => {
    const plan = await planMongodb({ type: "mongodb" });

    expect(plan.type).toBe("mongodb");
    expect(plan.artifact).toEqual({ kind: "ref", ref: "mongo:7" });
    expect(plan.environment).toMatchObject({
      MONGO_INITDB_ROOT_USERNAME: "lando",
      MONGO_INITDB_ROOT_PASSWORD: "lando",
      MONGO_INITDB_DATABASE: "myapp",
    });
    const volumes = plan.mounts.filter((mount) => mount.type === "volume");
    expect(volumes).toHaveLength(1);
    expect(volumes[0]?.store).toBe("lando-myapp--db--mongodb-data");
    expect(String(volumes[0]?.target)).toBe("/data/db");
    expect(volumes[0]?.readOnly).toBe(false);
    expect(plan.endpoints).toEqual([
      { kind: "internal", port: 27017, protocol: "tcp", name: "db", primary: true },
    ]);
    expect(plan.mounts.find((m) => String(m.target) === MONGODB_CONFIG_TARGET)).toBeUndefined();
    expect(plan.command).toBeUndefined();
  });

  test("database defaults to appRoot basename when no explicit appName is provided", async () => {
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "otherapp",
      services: { db: { type: "mongodb" } },
    });
    const service = landofile.services?.[ServiceName.make("db")];
    if (service === undefined) throw new Error("db service missing");

    const plan = await composeServicePlan({
      serviceType: mongodbServiceType,
      service,
      appRoot: "/srv/apps/otherapp",
      serviceName: "db",
      metadata,
      featureOverrides,
    });

    expect(plan.environment.MONGO_INITDB_DATABASE).toBe("otherapp");
    expect(plan.mounts.find((mount) => mount.type === "volume")?.store).toBe(
      "lando-otherapp--db--mongodb-data",
    );
  });

  test("respects user, database, image, port, and runtime overrides", async () => {
    const plan = await planMongodb({
      type: "mongodb",
      image: "mongo:8",
      port: 37017,
      user: "myuser",
      creds: { database: "mydb" },
      command: ["mongod", "--auth", "--wiredTigerCacheSizeGB", "0.5"],
      entrypoint: ["docker-entrypoint.sh"],
      working_dir: PortablePath.make("/data/db"),
    });

    expect(plan.artifact).toEqual({ kind: "ref", ref: "mongo:8" });
    expect(firstEndpointPort(plan)).toBe(37017);
    expect(plan.environment).toMatchObject({
      MONGO_INITDB_ROOT_USERNAME: "lando",
      MONGO_INITDB_ROOT_PASSWORD: "lando",
      MONGO_INITDB_DATABASE: "mydb",
    });
    expect(plan.command).toEqual(["mongod", "--auth", "--wiredTigerCacheSizeGB", "0.5"]);
    expect(plan.entrypoint).toEqual(["docker-entrypoint.sh"]);
    expect(String(plan.workingDirectory)).toBe("/data/db");
    expect(plan.user).toBe("myuser");
  });

  test("leaves authored service dependencies for planner normalization", async () => {
    const plan = await planMongodb({ type: "mongodb", depends_on: ["api"] });

    expect(plan.dependsOn).toEqual([]);
  });

  test("keeps the readiness budget when planning the default probe", async () => {
    const plan = await planMongodb({ type: "mongodb" });

    expect(plan.healthcheck).toMatchObject({
      kind: "tcp",
      target: { port: 27017, transport: "tcp", names: [], primary: false },
      intervalSeconds: 10,
      timeoutSeconds: 5,
      retries: 5,
      startPeriodSeconds: 30,
    });
  });

  test("tracks the overridden port in the daemon and readiness probe", async () => {
    const plan = await planMongodb({ type: "mongodb", port: 47017 });

    expect(firstEndpointPort(plan)).toBe(47017);
    expect(plan.command).toEqual(["mongod", "--port", "47017"]);
    expect(plan.environment.LANDO_DB_PORT).toBe("47017");
    expect(plan.healthcheck?.target?.port).toBe(47017);
    expect(plan.readiness?.target?.port).toBe(47017);
  });

  test("preserves authored environment variables alongside mongo defaults", async () => {
    const plan = await planMongodb({
      type: "mongodb",
      environment: { EXTRA_VAR: "extra", MONGO_INITDB_ROOT_PASSWORD: "custom-pass" },
    });

    expect(plan.environment).toMatchObject({
      EXTRA_VAR: "extra",
      MONGO_INITDB_ROOT_PASSWORD: "custom-pass",
    });
  });

  test("authored complete creds win as MONGO_INITDB_* and LANDO_DB_*", async () => {
    // Given
    const creds = {
      user: "mongo-user",
      password: "mongo-pass",
      database: "mongo-db",
    };

    // When
    const plan = await planMongodb({ type: "mongodb", creds });

    // Then
    expect(plan.environment).toMatchObject({
      MONGO_INITDB_ROOT_USERNAME: creds.user,
      MONGO_INITDB_ROOT_PASSWORD: creds.password,
      MONGO_INITDB_DATABASE: creds.database,
      LANDO_DB_USER: creds.user,
      LANDO_DB_PASSWORD: creds.password,
      LANDO_DB_NAME: creds.database,
    });
    expect(plan.environment).not.toHaveProperty("LANDO_DB_ROOT_PASSWORD");
  });

  test("resolve contributes mongosh tooling with an encoded MONGO_URI", async () => {
    // Given
    const creds = {
      user: "u/ser",
      password: "p@ss word",
      database: "d/b",
    };

    // When
    const resolution = await resolveMongodb({ type: "mongodb", creds });

    // Then
    expect(resolution.tooling).toEqual({
      mongosh: {
        wrapper: true,
        service: "db",
        cmd: expect.any(Array),
        env: {
          MONGO_URI: `mongodb://${encodeURIComponent(creds.user)}:${encodeURIComponent(creds.password)}@127.0.0.1:27017/${encodeURIComponent(creds.database)}?authSource=admin`,
        },
      },
    });
    expect(resolution.normalizedConfig.creds).toEqual(creds);
    expect(resolution.tooling?.mongosh?.cmd).not.toContain(creds.password);
  });

  test("mongosh MONGO_URI uses the overridden service port", async () => {
    const creds = { user: "lando", password: "lando", database: "myapp" };
    const resolution = await resolveMongodb({ type: "mongodb", port: 47017, creds });

    expect(resolution.tooling?.mongosh?.env).toEqual({
      MONGO_URI: `mongodb://${creds.user}:${creds.password}@127.0.0.1:47017/${creds.database}?authSource=admin`,
    });
  });

  test("LANDO_DB_* is not on normalizedConfig.environment", async () => {
    // Given
    const creds = {
      user: "mongo-user",
      password: "mongo-pass",
      database: "mongo-db",
    };

    // When
    const resolution = await resolveMongodb({ type: "mongodb", creds });

    // Then
    expect(resolution.normalizedConfig.environment?.LANDO_DB_USER).toBeUndefined();
    expect(resolution.normalizedConfig.environment?.LANDO_DB_PASSWORD).toBeUndefined();
    expect(resolution.normalizedConfig.environment?.LANDO_DB_NAME).toBeUndefined();
    expect(resolution.normalizedConfig.environment?.LANDO_DB_ROOT_PASSWORD).toBeUndefined();
    expect(resolution.normalizedConfig.creds).toEqual(creds);
  });

  test("mounts configFiles.server read-only and sets mongod --config when no authored command", async () => {
    const plan = await planMongodb({
      type: "mongodb",
      configFiles: { server: "config/mongod.conf" },
    });

    expect(plan.mounts).toContainEqual({
      origin: "service",
      type: "bind",
      source: "/srv/apps/myapp/config/mongod.conf",
      relativeTo: "app",
      target: MONGODB_CONFIG_TARGET,
      readOnly: true,
      realization: "passthrough",
    });
    expect(plan.command).toEqual(["mongod", "--config", "/etc/lando/mongod.conf", "--port", "27017"]);
  });

  test("mounts configFiles.server but keeps an authored command", async () => {
    const plan = await planMongodb({
      type: "mongodb",
      port: 47017,
      configFiles: { server: "config/mongod.conf" },
      command: ["mongod", "--auth", "--wiredTigerCacheSizeGB", "0.5"],
    });

    expect(plan.mounts).toContainEqual({
      origin: "service",
      type: "bind",
      source: "/srv/apps/myapp/config/mongod.conf",
      relativeTo: "app",
      target: MONGODB_CONFIG_TARGET,
      readOnly: true,
      realization: "passthrough",
    });
    expect(plan.command).toEqual(["mongod", "--auth", "--wiredTigerCacheSizeGB", "0.5"]);
  });

  test("a password-only creds block keeps the default user and database", async () => {
    const plan = await planMongodb({ type: "mongodb", creds: { password: "hunter2" } });

    expect(plan.environment).toMatchObject({
      MONGO_INITDB_ROOT_USERNAME: "lando",
      MONGO_INITDB_ROOT_PASSWORD: "hunter2",
      MONGO_INITDB_DATABASE: "myapp",
    });
  });

  test("rejects creds.rootPassword because user and password are the root account", async () => {
    await expect(
      resolveMongodb({ type: "mongodb", creds: { rootPassword: "root-secret" } }),
    ).rejects.toMatchObject({
      _tag: "ServiceTypeError",
      issues: [expect.objectContaining({ path: ["creds", "rootPassword"] })],
    });
  });
});
