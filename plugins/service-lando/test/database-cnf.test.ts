import { describe, expect, test } from "bun:test";
import { ServiceConfig, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import { Schema } from "effect";
import { CHECKED_MYSQLD_LAUNCHER, planMysqlApp } from "./support/mysql-planner.ts";

const db = ServiceName.make("db");
const FILES = {
  mysql: "/etc/mysql/lando/my.cnf",
  mariadb: "/etc/mysql/conf.d/zz-lando-settings.cnf",
} as const;
const HEADER =
  "[mysqld]\n# Lando writes this file from the cnf: settings of this service in the Landofile.\n# Change them there, then run lando restart.\n";
const FAMILIES = ["mysql", "mariadb"] as const;
type Family = (typeof FAMILIES)[number];

const planDb = async (input: Readonly<Record<string, unknown>>): Promise<ServicePlan> => {
  const plan = await planMysqlApp({ [db]: Schema.decodeUnknownSync(ServiceConfig)(input) });
  const service = plan.services[db];
  if (service === undefined) throw new Error("planned database service missing");
  return service;
};

const optionFile = (plan: ServicePlan, family: Family) =>
  plan.mounts.filter((mount) => mount.target === FILES[family]);

/** The option lines of the planned file, without the group and header. */
const optionLines = (plan: ServicePlan, family: Family) =>
  optionFile(plan, family).flatMap((mount) =>
    mount.type === "inline" ? mount.content.slice(HEADER.length).trimEnd().split("\n") : [],
  );

/** The issues a refused plan reports, as path, reason pairs. */
const refusal = async (input: Readonly<Record<string, unknown>>) => {
  const error: unknown = await planDb(input).then(
    () => undefined,
    (cause: unknown) => cause,
  );
  if (!(typeof error === "object" && error !== null && "issues" in error && Array.isArray(error.issues)))
    throw new Error(`expected planning to fail with issues, got ${String(error)}`);
  return error.issues.map((issue: { path: ReadonlyArray<unknown>; reason?: unknown }) => ({
    path: issue.path.slice(2),
    reason: issue.reason,
  }));
};

const cnf = { sql_mode: "", max_allowed_packet: "256M", innodb_file_per_table: true, max_connections: 50 };
const RENDERED = `${HEADER}innodb_file_per_table = ON\nmax_allowed_packet = 256M\nmax_connections = 50\nsql_mode = ""\n`;

describe.each(FAMILIES)("%s cnf settings", (family) => {
  test("mount one read-only [mysqld] option file", async () => {
    // Given / When
    const plan = await planDb({ type: family, cnf });
    // Then
    expect(optionFile(plan, family)).toEqual([
      {
        type: "inline",
        target: expect.stringMatching(FILES[family]),
        content: RENDERED,
        mode: 0o444,
        readOnly: true,
        origin: "service",
      },
    ]);
  });

  test("leave the image and its build alone", async () => {
    // Given / When
    const [plain, tuned] = [await planDb({ type: family }), await planDb({ type: family, cnf })];
    // Then
    expect(tuned.artifact).toEqual(plain.artifact);
  });

  test.each([
    { ownership: { image: `${family}:latest` } },
    { ownership: { image: `docker.io/library/${family}:lts` } },
    { ownership: { command: ["docker-entrypoint.sh", family] } },
    { ownership: { build: { artifact: ["true"] } } },
  ])("apply to an official image with $ownership", async ({ ownership }) => {
    // Given / When
    const plan = await planDb({ type: family, ...ownership, cnf });
    // Then
    expect(optionFile(plan, family)).toHaveLength(1);
  });

  test.each([
    { ownership: { image: "example/database:8" } },
    { ownership: { image: `ghcr.io/library/${family}:8` } },
    { ownership: { build: { context: "." } } },
  ])("refuse a runtime with unproven option files $ownership", async ({ ownership }) => {
    // Given / When / Then
    expect(await refusal({ type: family, ...ownership, cnf })).toEqual([
      { path: ["cnf"], reason: "settings.unproven-runtime" },
    ]);
  });

  test("mount nothing for an empty map, even on a custom image", async () => {
    // Given / When
    const plan = await planDb({ type: family, image: "example/database:8", cnf: {} });
    // Then
    expect(optionFile(plan, family)).toEqual([]);
    expect(plan.environment).not.toHaveProperty("MYSQL_HOME");
  });

  test.each(["", "/.."])("refuse an authored mount that hides the file (%p)", async (suffix) => {
    // Given / When / Then
    expect(await refusal({ type: family, cnf, mounts: [`./conf:${FILES[family]}${suffix}`] })).toEqual([
      { path: ["cnf"], reason: "settings.reserved-mount" },
    ]);
  });

  test("refuse options Lando manages under either spelling", async () => {
    // Given
    const managed = {
      port: 3307,
      socket: "/tmp/x.sock",
      datadir: "/data",
      "skip-networking": true,
      skip_grant_tables: true,
    };
    // When
    const issues = await refusal({ type: family, cnf: managed });
    // Then
    expect(issues).toEqual(
      Object.keys(managed).map((key) => ({ path: ["cnf", key], reason: "settings.managed-key" })),
    );
  });

  test("refuse one option under two spellings, at both", async () => {
    // Given / When / Then
    expect(
      await refusal({ type: family, cnf: { "max-allowed-packet": "1G", max_allowed_packet: "16M" } }),
    ).toEqual([
      { path: ["cnf", "max-allowed-packet"], reason: "settings.not-repeatable" },
      { path: ["cnf", "max_allowed_packet"], reason: "settings.not-repeatable" },
    ]);
  });

  test.each([
    { value: true, line: "log_bin = binlog" },
    { value: false, line: "skip_log_bin = ON" },
    { value: "mysql-bin", line: "log_bin = mysql-bin" },
  ])("write log_bin: $value as a line that means it", async ({ value, line }) => {
    // Given / When / Then
    expect(optionLines(await planDb({ type: family, cnf: { log_bin: value } }), family)).toEqual([line]);
  });

  test.each([
    { log_bin: "OFF" },
    { log_bin: "" },
    { "log-bin": 1 },
    { skip_log_bin: false },
    { "disable-log-bin": true },
  ])("refuse a binary log setting the server would misread %j", async (setting) => {
    // Given / When / Then
    expect(await refusal({ type: family, cnf: setting })).toEqual([
      { path: ["cnf", Object.keys(setting)[0]], reason: "settings.value" },
    ]);
  });
});

describe("mysql launcher and environment", () => {
  test("point the server at the option file only when cnf is set", async () => {
    // Given / When / Then
    expect((await planDb({ type: "mysql", cnf })).environment.MYSQL_HOME).toBe("/etc/mysql/lando");
    expect((await planDb({ type: "mysql" })).environment).not.toHaveProperty("MYSQL_HOME");
  });

  test("refuse an authored MYSQL_HOME only when cnf needs it", async () => {
    // Given
    const environment = { MYSQL_HOME: "/opt/mysql" };
    // When / Then
    expect(await refusal({ type: "mysql", environment, cnf })).toEqual([
      { path: ["environment", "MYSQL_HOME"], reason: undefined },
    ]);
    expect((await planDb({ type: "mysql", environment })).environment.MYSQL_HOME).toBe("/opt/mysql");
  });

  test.each([true, false, "mysql-bin"])("leave binary logging to cnf for log_bin: %p", async (value) => {
    // Given / When / Then
    expect((await planDb({ type: "mysql", cnf: { "log-bin": value } })).command).not.toContain(
      "--skip-log-bin",
    );
  });

  test("keep the default launcher flag for other settings", async () => {
    // Given / When / Then
    expect((await planDb({ type: "mysql", cnf })).command).toContain("--skip-log-bin");
  });

  test("check cnf options before the first start creates the data directory", async () => {
    // Given / When / Then
    const { command } = await planDb({ type: "mysql", cnf });
    expect(command?.slice(0, 4)).toEqual([...CHECKED_MYSQLD_LAUNCHER]);
  });

  test.each(["mysql:8.0.36", "mysql:5.7", "docker.io/library/mysql:lts"])(
    "check the options on the official image %s and keep everything else as it is without cnf",
    async (image) => {
      // Given / When
      const [tuned, plain, empty] = await Promise.all(
        [{ cnf }, {}, { cnf: {} }].map((settings) =>
          planDb({ type: "mysql", image, port: 4306, ...settings }),
        ),
      );
      // Then: the port still reaches the server through its environment, not a flag.
      const [server, ...options] = plain?.command ?? [];
      expect(server).toBe("mysqld");
      expect(options).toContain("--skip-log-bin");
      expect(tuned?.command).toEqual([...CHECKED_MYSQLD_LAUNCHER, ...options]);
      expect(tuned?.environment).toEqual({ ...plain?.environment, MYSQL_HOME: "/etc/mysql/lando" });
      expect(tuned?.environment.MYSQL_TCP_PORT).toBe("4306");
      expect(tuned?.endpoints).toEqual(plain?.endpoints);
      expect(tuned?.healthcheck).toEqual(plain?.healthcheck);
      expect(tuned?.dataVersion).toEqual(plain?.dataVersion);
      expect({ ...empty, metadata: undefined }).toEqual({ ...plain, metadata: undefined });
    },
  );

  test.each([{ command: ["docker-entrypoint.sh", "mysqld"] }, { entrypoint: ["docker-entrypoint.sh"] }])(
    "leave an authored process alone on a pinned image: %j",
    async (process) => {
      // Given / When
      const plan = await planDb({ type: "mysql", image: "mysql:8.0.36", ...process, cnf });
      // Then
      expect({ command: plan.command, entrypoint: plan.entrypoint }).toEqual({
        command: undefined,
        entrypoint: undefined,
        ...process,
      });
    },
  );
});
