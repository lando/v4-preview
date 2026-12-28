import { describe, expect, test } from "bun:test";
import { ServiceConfig, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import { Schema } from "effect";
import { postgresServiceType } from "../src/services/postgres.ts";
import { planMysqlApp } from "./support/mysql-planner.ts";
import { CHECKED_POSTGRES_LAUNCHER } from "./support/postgres-launcher.ts";
import { refusedIssues } from "./support/refused-plan.ts";

const db = ServiceName.make("db");
const conf = { max_connections: 50 };
const PRELOAD = "shared_preload_libraries=b,c";

const planDb = async (input: Readonly<Record<string, unknown>>): Promise<ServicePlan> => {
  const plan = await planMysqlApp({
    [db]: Schema.decodeUnknownSync(ServiceConfig)({ type: "postgres", ...input }),
  });
  const service = plan.services[db];
  if (service === undefined) throw new Error("planned database service missing");
  return service;
};

const refusal = (input: Readonly<Record<string, unknown>>) => refusedIssues(planDb(input));

describe("an inherited PostgreSQL image command during migration", () => {
  test.each([
    [
      ["postgres", "-c", PRELOAD, "--cron.database-name=app"],
      [PRELOAD, "cron.database_name=app"],
    ],
    [["-cwork_mem=8MB", "--help"], ["work_mem=8MB"]],
    [["/bin/sh", "-c", "exec postgres -c work_mem=8MB -c port=$PORT # -c fake=yes"], ["work_mem=8MB"]],
    [["/bin/sh", "-c", "postgres -c work_mem=8MB\necho -c fake=yes"], ["work_mem=8MB"]],
    [["sh", "-c", "-c work_mem=8MB"], []],
    [["sh", "-c", "exec docker-entrypoint.sh -c work_mem=8MB"], ["work_mem=8MB"]],
    [["sh", "-c", "postgres -c work_mem=`printf 8MB`"], []],
    [["postgres", "--", "-c", PRELOAD], []],
    [["echo", "postgres", "-c", PRELOAD], []],
    [["pg_ctl", "-c", PRELOAD], []],
    [["postgres", "-c", "missing_assignment"], []],
    [[], []],
  ] as const)("reads only server settings from %j", (command, settings) => {
    const migration = postgresServiceType.migrationForImageCommand?.(command);
    expect(migration?.dump.command.slice(4) ?? []).toEqual([...settings]);
    expect(migration?.load.command.slice(4) ?? []).toEqual([...settings]);
  });
});

describe("postgres conf settings", () => {
  test("reach the server before the port and extraArgs", async () => {
    // Given / When
    const { command } = await planDb({
      port: 5433,
      conf: {
        work_mem: "8MB",
        jit: false,
        "auto_explain.log_analyze": true,
        random_page_cost: 1.1,
        effective_cache_size: 1e21,
        search_path: '"$user", public',
        default_text_search_config: "",
      },
      extraArgs: ["-c", "work_mem=16MB"],
    });
    // Then
    expect(command).toEqual([
      ...CHECKED_POSTGRES_LAUNCHER,
      ...[
        "auto_explain.log_analyze=on",
        "default_text_search_config=",
        "effective_cache_size=1000000000000000000000",
        "jit=off",
        "random_page_cost=1.1",
        'search_path="$user", public',
        "work_mem=8MB",
        "port=5433",
        "work_mem=16MB",
      ].flatMap((setting) => ["-c", setting]),
    ]);
  });

  test.each([
    [{}, []],
    [{ conf: { work_mem: "8MB" }, extraArgs: ["--shared-preload-libraries=b,c"] }, ["work_mem=8MB", PRELOAD]],
    [{ command: ["postgres", "-c", "Shared_Preload_Libraries=b,c"] }, [PRELOAD]],
    [{ command: ["env", "LANG=C", "postgres", "-c", PRELOAD] }, [PRELOAD]],
    [{ command: ["-cshared_preload_libraries=b,c"] }, [PRELOAD]],
    [
      { command: "exec postgres -c 'log_line_prefix=%m ' -c port=$PORT -c shared_preload_libraries=b,c" },
      ["log_line_prefix=%m ", PRELOAD],
    ],
    [{ command: ["bash", "-c", "postgres -c shared_preload_libraries=b,c; echo -c a=b"] }, [PRELOAD]],
    [{ command: ["pg_autoctl", "-c", "not=a setting"] }, []],
    [
      {
        command: ["postgres", "-D", "/srv/postgres", "-c", "log_directory=/var/log/postgres", "-c", PRELOAD],
      },
      ["log_directory=/var/log/postgres", PRELOAD],
    ],
    [{ entrypoint: ["docker-entrypoint.sh", "postgres"], command: ["-c", PRELOAD] }, [PRELOAD]],
    [{ entrypoint: ["/usr/local/bin/postgres", "-c", PRELOAD] }, [PRELOAD]],
  ])("apply while data moves to a new version: %j", async (input, settings) => {
    // Given / When
    const upgrade = (await planDb(input)).dataVersion?.series?.upgrade;
    // Then
    if (typeof upgrade !== "object") throw new Error("PostgreSQL plans no data migration");
    for (const side of [upgrade.dump, upgrade.load]) {
      expect(side.command.slice(4)).toEqual(settings);
      expect(side.mounts).toBeUndefined();
    }
  });

  test("come from the file an authored command names while data moves to a new version", async () => {
    // Given / When
    const upgrade = (await planDb({ command: "postgres -c config_file=/etc/pg.conf" })).dataVersion?.series
      ?.upgrade;
    // Then
    if (typeof upgrade !== "object") throw new Error("PostgreSQL plans no data migration");
    expect([upgrade.dump.mounts, upgrade.load.mounts]).toEqual([["/etc/pg.conf"], ["/etc/pg.conf"]]);
  });

  test.each([
    "postgres:16.4",
    "docker.io/library/postgres:17-alpine",
    `postgres@sha256:${"ab".repeat(32)}`,
    "pgvector/pgvector:pg18",
    "postgis/postgis:17-3.5",
  ])("apply on %s", async (image) => {
    // Given / When / Then
    expect((await planDb({ image, home: false, conf })).command).toContain("max_connections=50");
  });

  test("apply on an official image with its own build steps", async () => {
    // Given / When / Then
    expect((await planDb({ build: { artifact: ["true"] }, conf })).command).toContain("max_connections=50");
  });

  test.each([
    [{ image: "example/postgres:16" }, "command: [postgres, -c, name=value]"],
    [{ image: "pgvector/other:pg18" }, "command: [postgres, -c, name=value]"],
    [{ build: { context: "./db" } }, "remove the build context"],
    [{ command: ["postgres"] }, "remove command:"],
    [{ entrypoint: ["docker-entrypoint.sh"] }, "remove entrypoint:"],
  ])("are refused where Lando does not start the server: %j", async (ownership, suggestion) => {
    // Given / When / Then
    expect(await refusal({ ...ownership, conf })).toEqual([
      {
        path: ["conf"],
        reason: "settings.unproven-runtime",
        suggestion: expect.stringContaining(suggestion),
      },
    ]);
  });

  test("ask for nothing when the map is empty", async () => {
    // Given / When / Then
    expect((await planDb({ image: "example/postgres:16", conf: {} })).command).toBeUndefined();
    expect((await planDb({ conf: {} })).command).toBeUndefined();
  });

  test("refuse settings Lando manages in any letter case", async () => {
    // Given
    const managed = [
      "port",
      "Config_File",
      "data_directory",
      "LISTEN_ADDRESSES",
      "unix_socket_directories",
      "hba_file",
      "ident_file",
    ];
    // When
    const issues = await refusal({ conf: Object.fromEntries(managed.map((key) => [key, "x"])) });
    // Then
    expect(issues).toEqual(
      managed.map((key) => ({
        path: ["conf", key],
        reason: "settings.managed-key",
        suggestion: expect.any(String),
      })),
    );
  });

  test("refuse one setting in two letter cases, at both", async () => {
    // Given / When / Then
    expect(await refusal({ conf: { TimeZone: "UTC", timezone: "Europe/Paris" } })).toMatchObject([
      { path: ["conf", "TimeZone"], reason: "settings.not-repeatable" },
      { path: ["conf", "timezone"], reason: "settings.not-repeatable" },
    ]);
  });

  test.each(["a\0b", "a\nb", "a\tb"])("refuse the control character in %j", async (value) => {
    // Given / When / Then
    expect(await refusal({ conf: { application_name: value } })).toMatchObject([
      { path: ["conf", "application_name"], reason: "settings.unrepresentable" },
    ]);
  });
});
