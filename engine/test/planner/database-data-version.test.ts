import { expect, test } from "bun:test";
import { LandofileValidationError } from "@lando/sdk/errors";
import { definePlugin } from "@lando/sdk/plugins";
import {
  PluginManifest,
  ServiceName,
  classifyDataVersionRefusal,
  evaluateDataVersionRecords,
  stampDataVersionImage,
} from "@lando/sdk/schema";
import type { AppFeatureDefinition, ServiceFeatureDefinition, ServiceType } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { Effect, Schema } from "effect";
import { bundledPluginModules } from "../../src/composition.ts";
import * as PluginRegistry from "../../src/plugins/registry.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { planApp } from "../plan-app.ts";

const laterProcess: ServiceFeatureDefinition = {
  id: "test.database-process",
  priority: 700,
  apply: (ctx) =>
    Effect.sync(() => ctx.setCommand(["postgres", "-D", "/different"], { extraArgs: () => undefined })),
};
const child: ServiceType = {
  id: "custom-postgres-child",
  name: "Custom PostgreSQL child",
  base: "lando",
  extends: "postgres",
  schema: Schema.Unknown,
  resolve: ({ service: normalizedConfig }) =>
    Effect.succeed({ base: "lando", normalizedConfig, features: [{ id: laterProcess.id }] }),
};
const laterArtifact: AppFeatureDefinition = {
  id: "test.database-artifact",
  priority: 700,
  selectors: { names: ["artifact"] },
  apply: (ctx) =>
    Effect.sync(() =>
      ctx.forEachMutable((service) => service.setArtifact({ kind: "ref", ref: "example/postgres:17" })),
    ),
};
const plugin = definePlugin({
  name: "@example/data-version-overrides",
  manifest: Schema.decodeUnknownSync(PluginManifest)({
    name: "@example/data-version-overrides",
    version: "1.0.0",
    api: 4,
    entry: "index.js",
    contributes: {
      serviceTypes: [child.id],
      serviceFeatures: [laterProcess.id],
      appFeatures: [laterArtifact.id],
    },
  }),
  serviceTypes: new Map([[child.id, child]]),
  serviceFeatures: new Map([[laterProcess.id, laterProcess]]),
  appFeatures: new Map([[laterArtifact.id, laterArtifact]]),
});

const plan = (services: Readonly<Record<string, unknown>>, overrides = false) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const appRoot = "/srv/database-data-version";
      const landofile = yield* compileTestLandofile({ name: "database-version", services }, appRoot);
      return yield* planApp(
        {
          purpose: "create",
          landofile,
          appRoot,
          providerCapabilities: { ...TestRuntimeProvider.capabilities, artifactBuild: true },
        },
        overrides
          ? PluginRegistry.layerWith({ app: false, user: false }, [...bundledPluginModules(), plugin])
          : PluginRegistry.layer,
      );
    }),
  );

/** PostgreSQL cannot open another major version's files, so its contract carries the commands that move them. */
const moves = { dump: { command: expect.any(Array) }, load: { command: expect.any(Array) } };

test("plans a version contract for any database image and launch command, on the pinned PostgreSQL data path", async () => {
  const { services } = await plan({
    mariadb: { type: "mariadb:10.11" },
    mysql: { type: "mysql:8.4" },
    postgres: { type: "postgres", image: "postgres:17-alpine" },
    mongo: { type: "mongodb", image: "mongo:8.3" },
    custom: { type: "postgres", image: "example/postgres:16" },
    command: { type: "mariadb", command: ["custom"] },
    entrypoint: { type: "mysql", entrypoint: ["custom"] },
    built: { type: "mongodb", build: { context: ".", dockerfile_inline: "FROM mongo:7" } },
    digest: { type: "mariadb", image: `mariadb@sha256:${"a".repeat(64)}` },
    latest: { type: "mysql", image: "mysql:latest" },
    customTag: { type: "postgres", image: "postgres:bookworm" },
    pgdata: { type: "postgres", environment: { PGDATA: "/somewhere/else" } },
    pinned: { type: "postgres:16", environment: { PGDATA: "/var/lib/postgresql/data" } },
  });
  const version = (name: string) => services[ServiceName.make(name)]?.dataVersion;
  expect(version("mariadb")).toMatchObject({
    target: "/var/lib/mysql",
    series: { imageVersion: { env: "MARIADB_VERSION" }, depth: 2, upgrade: "in-place" },
  });
  expect(version("mysql")).toMatchObject({
    target: "/var/lib/mysql",
    series: { imageVersion: { env: "MYSQL_VERSION" }, depth: 2, upgrade: "in-place" },
  });
  expect(version("postgres")).toMatchObject({
    target: "/var/lib/postgresql/data",
    series: { imageVersion: { env: "PG_MAJOR" }, depth: 1, upgrade: moves },
  });
  expect(version("custom")).toEqual(version("postgres"));
  expect(version("customTag")).toEqual(version("postgres"));
  expect(version("pinned")).toEqual(version("postgres"));
  for (const name of ["command", "digest"]) expect(version(name)).toEqual(version("mariadb"));
  for (const name of ["entrypoint", "latest"]) expect(version(name)).toEqual(version("mysql"));
  // Only the acquired image says which version it is.
  for (const { dataVersion } of Object.values(services)) expect(dataVersion?.series?.image).toBeUndefined();
  expect(String(version("mongo")?.target)).toBe("/data/db");
  expect(version("built")).toEqual(version("mongo"));
  expect(version("mongo")?.series).toBeUndefined();
  expect(version("pgdata")?.series).toBeUndefined();
  expect(version("pgdata")?.refusals).not.toBeEmpty();
});

test.each([
  ["mysql", { MYSQL_VERSION: "26.10.0.1-1.el9", MYSQL_MAJOR: "innovation" }, "26.10"],
  ["mysql", { MYSQL_VERSION: "8" }, undefined],
  ["mariadb", { MARIADB_VERSION: "1:13.1.2+maria~ubu2404" }, "13.1"],
  ["mariadb", { MARIADB_VERSION: "11.4.2" }, "11.4"],
  ["postgres", { PG_MAJOR: "19", PG_VERSION: "19.0-1.pgdg13+1" }, "19"],
  ["postgres", { PG_VERSION: "19.0" }, undefined],
] as const)("reads the %s version an image states in %j", async (type, env, expected) => {
  const { services } = await plan({ db: { type } });
  const contract = services[ServiceName.make("db")]?.dataVersion;
  if (contract === undefined) throw new Error("Expected a planned database contract");
  const read = stampDataVersionImage(contract, { imageId: "sha256:new", env });
  expect(read.series?.image).toBe(expected);
  expect(read.series?.imageId).toBe("sha256:new");
  // Another image never inherits what the last one said.
  expect(stampDataVersionImage(read, {}).series).toEqual(contract.series);
});

test("keeps the version contract after a child launcher or app feature replaces its inputs", async () => {
  const { services } = await plan(
    {
      child: { type: child.id },
      artifact: { type: "postgres:17" },
    },
    true,
  );
  const process = services[ServiceName.make("child")];
  const artifact = services[ServiceName.make("artifact")];
  expect(process?.command).toEqual(["postgres", "-D", "/different"]);
  expect(artifact?.artifact).toEqual({ kind: "ref", ref: "example/postgres:17" });
  for (const service of [process, artifact]) {
    expect(service?.dataVersion?.refusals).not.toBeEmpty();
    expect(service?.dataVersion?.series?.imageVersion?.env).toBe("PG_MAJOR");
  }
});

test.each([
  ["mariadb:10.11", ["--max-connections=77"]],
  ["mysql:8.4", ["--max-connections=77"]],
  ["postgres:17", ["-c", "max_connections=77"]],
  ["postgres:19", ["-c", "max_connections=77"]],
] as const)(
  "keeps the %s version contract when extraArgs extend its stock launcher",
  async (type, extraArgs) => {
    const { services } = await plan({ db: { type, extraArgs }, plain: { type } });
    const db = services[ServiceName.make("db")];
    expect(db?.command?.slice(-extraArgs.length)).toEqual([...extraArgs]);
    // Moving the data takes the server's settings along, so only those commands may differ.
    const contract = (name: string) => {
      const found = services[ServiceName.make(name)]?.dataVersion;
      if (found?.series === undefined) throw new Error(`Expected a version contract for ${name}`);
      const { upgrade, ...series } = found.series;
      return { ...found, series: { ...series, inPlace: upgrade === "in-place" } };
    };
    expect(contract("db")).toEqual(contract("plain"));
  },
);

test("rejects database extraArgs when a later feature replaces the stock launcher", async () => {
  await expect(
    plan(
      {
        db: { type: child.id, extraArgs: ["-c", "max_connections=77"] },
        artifact: { type: "postgres:17" },
      },
      true,
    ),
  ).rejects.toMatchObject({
    _tag: "LandofileValidationError",
    issues: [{ path: ["services", "db", "extraArgs"] }],
  });
});

test.each([
  ["mysql", ["--datadir=/other"]],
  ["mariadb", ["--datadir", "/other"]],
  ["postgres", ["-D/other"]],
  ["postgres", ["-c", "data_directory=/other"]],
] as const)("refuses %s data directory flags in extraArgs: %j", async (type, extraArgs) => {
  const error = await plan({ db: { type, extraArgs } }).catch((error: unknown) => error);
  expect(error).toBeInstanceOf(LandofileValidationError);
  if (error instanceof LandofileValidationError)
    expect(error.issues[0]).toMatchObject({
      path: ["services", "db", "extraArgs", 0],
      suggestion: expect.stringContaining("default data directory"),
    });
});

test("classifies actual database startup diagnostics and reads MySQL upgrade history", async () => {
  const { services } = await plan({
    mysql: { type: "mysql:8.0" },
    postgres: { type: "postgres:17" },
    mongo: { type: "mongodb", image: "mongo:8.3" },
  });
  const mysql = services[ServiceName.make("mysql")]?.dataVersion;
  const postgres = services[ServiceName.make("postgres")]?.dataVersion;
  const mongo = services[ServiceName.make("mongo")]?.dataVersion;
  if (mysql === undefined || postgres === undefined || mongo === undefined)
    throw new Error("Expected all three planned database contracts");
  const history =
    '{"file_format":"1","upgrade_history":[{"date":"2026-11-27 22:58:48","version":"8.4.13","maturity":"LTS","update_history":[{"date":"2026-11-27 22:58:48","version_with_update":"8.4.13.0"}]}]}';
  expect(
    evaluateDataVersionRecords(new Map([["/var/lib/mysql/mysql_upgrade_history", history]]), mysql),
  ).toEqual({
    kind: "verified",
    version: "8.4",
  });
  const header80 =
    "40 232 170 240 0 0 0 0 0 1 56 174 0 0 0 1 0 0 0 0 1 194 187 209 0 8 0 0 0 0 0 0 0 0 255 255 255 254";
  expect(evaluateDataVersionRecords(new Map([["/var/lib/mysql/mysql.ibd", header80]]), mysql)).toEqual({
    kind: "verified",
    version: "8.0",
  });
  expect(
    classifyDataVersionRefusal(mysql, {
      exitCode: 1,
      lines: [
        "[ERROR] [MY-014061] [InnoDB] Invalid MySQL server downgrade: Cannot downgrade from 80413 to 80046. Downgrade is only permitted between patch releases.",
      ],
    })?.finding,
  ).toEqual({ direction: "downgrade", evidence: "server", dataVersion: "8.4", imageVersion: "8.0" });
  expect(
    classifyDataVersionRefusal(postgres, {
      exitCode: 1,
      lines: [
        "FATAL:  database files are incompatible with server",
        "DETAIL:  The data directory was initialized by PostgreSQL version 16, which is not compatible with this version 17.11 (Debian 17.11-1.pgdg13+2).",
      ],
    })?.finding,
  ).toEqual({ direction: "upgrade", evidence: "server", dataVersion: "16", imageVersion: "17" });
  const lines = ['{"s":"F","msg":"UPGRADE PROBLEM: Invalid featureCompatibilityVersion document"}'];
  const refusal = classifyDataVersionRefusal(mongo, { exitCode: 62, lines });
  expect(refusal?.finding).toEqual({ direction: "incompatible", evidence: "server" });
  expect(refusal?.hint).toContain("setFeatureCompatibilityVersion");
  expect(classifyDataVersionRefusal(mongo, { exitCode: 1, lines })).toBeUndefined();
});

test("classifies PostgreSQL 18 and 19 cross-major data directories as ones to move", async () => {
  const { services } = await plan({
    pg19: { type: "postgres:19" },
    pg18: { type: "postgres:18" },
  });
  const pg19Service = services[ServiceName.make("pg19")];
  const pg19 = pg19Service?.dataVersion;
  const pg18 = services[ServiceName.make("pg18")]?.dataVersion;
  if (pg19 === undefined || pg18 === undefined)
    throw new Error("Expected planned PostgreSQL 18 and 19 data-version contracts");
  expect(pg19Service?.artifact).toEqual({ kind: "ref", ref: "postgres:19" });
  expect(pg19.series).toMatchObject({ upgrade: moves, depth: 1 });
  expect(
    evaluateDataVersionRecords(new Map([["/var/lib/postgresql/data/PG_VERSION", "18\n"]]), pg19),
  ).toEqual({
    kind: "verified",
    version: "18",
  });
  expect(
    evaluateDataVersionRecords(new Map([["/var/lib/postgresql/data/PG_VERSION", "19\n"]]), pg18),
  ).toEqual({
    kind: "verified",
    version: "19",
  });
  expect(
    classifyDataVersionRefusal(pg19, {
      exitCode: 1,
      lines: [
        "FATAL:  database files are incompatible with server",
        "DETAIL:  The data directory was initialized by PostgreSQL version 18, which is not compatible with this version 19.0 (Debian 19.0-2.pgdg13+1).",
      ],
    })?.finding,
  ).toEqual({ direction: "upgrade", evidence: "server", dataVersion: "18", imageVersion: "19" });
  expect(
    classifyDataVersionRefusal(pg18, {
      exitCode: 1,
      lines: [
        "FATAL:  database files are incompatible with server",
        "DETAIL:  The data directory was initialized by PostgreSQL version 19, which is not compatible with this version 18.6 (Debian 18.6-1.pgdg13+2).",
      ],
    })?.finding,
  ).toEqual({ direction: "downgrade", evidence: "server", dataVersion: "19", imageVersion: "18" });
});
