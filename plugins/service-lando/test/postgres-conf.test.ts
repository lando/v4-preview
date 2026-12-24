import { describe, expect, test } from "bun:test";
import { ServiceConfig, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import { Schema } from "effect";
import { planMysqlApp } from "./support/mysql-planner.ts";
import { CHECKED_POSTGRES_LAUNCHER } from "./support/postgres-launcher.ts";

const db = ServiceName.make("db");
const conf = { max_connections: 50 };

const planDb = async (input: Readonly<Record<string, unknown>>): Promise<ServicePlan> => {
  const plan = await planMysqlApp({
    [db]: Schema.decodeUnknownSync(ServiceConfig)({ type: "postgres", ...input }),
  });
  const service = plan.services[db];
  if (service === undefined) throw new Error("planned database service missing");
  return service;
};

/** The issues a refused plan reports, below the service. */
const refusal = async (input: Readonly<Record<string, unknown>>) => {
  const error: unknown = await planDb(input).then(
    () => undefined,
    (cause: unknown) => cause,
  );
  if (!(typeof error === "object" && error !== null && "issues" in error && Array.isArray(error.issues)))
    throw new Error(`expected planning to fail with issues, got ${String(error)}`);
  return error.issues.map(
    (issue: { path: ReadonlyArray<unknown>; reason?: unknown; suggestion?: unknown }) => ({
      path: issue.path.slice(2),
      reason: issue.reason,
      suggestion: issue.suggestion,
    }),
  );
};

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
