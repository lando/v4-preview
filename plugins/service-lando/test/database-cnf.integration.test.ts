import { describe, expect, test } from "bun:test";

import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import type { MysqlFamily } from "@lando/sdk/database-creds";
import { type AppPlan, ServiceName } from "@lando/sdk/schema";
import { Effect, Schedule } from "effect";

import { MARIADB_VERSIONS, mariadbServiceType } from "../src/services/mariadb.ts";
import { MYSQL_VERSIONS, mysqlServiceType } from "../src/services/mysql.ts";
import { composeCatalogConfigPlan } from "./support/catalog-config-app.ts";
import {
  acquireLiveApp,
  acquireTempAppRoot,
  defaultLiveAppLifecycle,
  execUntil,
  writeFixture,
} from "./support/live-app-scope.ts";

type Database = { readonly family: MysqlFamily; readonly version: string };

const DATABASES: ReadonlyArray<Database> = [
  ...MYSQL_VERSIONS.map((version) => ({ family: "mysql" as const, version })),
  ...MARIADB_VERSIONS.map((version) => ({ family: "mariadb" as const, version })),
];
const SERVICE_TYPES = { mysql: mysqlServiceType, mariadb: mariadbServiceType } as const;
/** A global text variable the server keeps as written and never runs outside replication. */
const TEXT_VARIABLE = { mysql: "init_replica", mariadb: "init_slave" } as const;

/** An option the image's own files set, and a value they do not use. */
const IMAGE_DEFAULT = {
  mysql: ["host_cache_size", 7],
  mariadb: ["expire_logs_days", 3],
} as const;

/** The server ignores an unknown `loose_` option, so each can carry any text through its parser. */
const corpusKey = (index: number) => `loose_lando_t${String(index).padStart(2, "0")}`;
// The longest line an option file holds is 4094 bytes.
const LONGEST = "x ".repeat(4094).slice(0, 4094 - `${corpusKey(0)} = ""`.length);

const TRICKY = ` a#b ; 'c' "d" \\n C:\\new\\ e=f héllo \\`;
const CORPUS: ReadonlyArray<readonly [authored: string | number | boolean, expected: string]> = [
  ...[
    "256M",
    "a b  c",
    " leading and trailing ",
    "a#b # c",
    "a;b ; c",
    "it's",
    "'single'",
    'say "hi"',
    '"double"',
    "C:\\new\\table\\s",
    "ends with \\",
    '\\"',
    "a=b = c",
    "",
    "[client]",
    "!includedir /tmp",
    "héllo ☃",
    "ON",
    LONGEST,
    TRICKY,
  ].map((text) => [text, text] as const),
  [true, "ON"],
  [false, "OFF"],
  [268435456, "268435456"],
  [-1, "-1"],
  [0.5, "0.5"],
];
const corpus = Object.fromEntries(CORPUS.map(([authored], index) => [corpusKey(index), authored]));

/** Appends arguments where the planner appends `extraArgs`: at the end of the launcher. */
const withExtraArgs = (plan: AppPlan, args: ReadonlyArray<string>): AppPlan => {
  const service = plan.services[ServiceName.make("db")];
  if (!Array.isArray(service?.command)) throw new Error("expected a Lando-owned launcher");
  return {
    ...plan,
    services: { [service.name]: { ...service, command: [...service.command, ...args] } },
  };
};

/** Starts the database and returns what the server and its option parser report. */
const observe = (
  { family, version }: Database,
  input: {
    readonly cnf: Readonly<Record<string, string | number | boolean>>;
    readonly serverFile?: string;
    readonly extraArgs?: ReadonlyArray<string>;
    readonly select: ReadonlyArray<string>;
  },
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const socketPath = resolveLiveProviderSocket()?.socketPath;
        if (socketPath === undefined) throw new Error("a live provider socket is required");
        const appRoot = yield* acquireTempAppRoot("lando-database-cnf-");
        if (input.serverFile !== undefined) yield* writeFixture(appRoot, "config/my.cnf", input.serverFile);
        const plan = yield* composeCatalogConfigPlan({
          serviceType: SERVICE_TYPES[family],
          slug: `cnf${family}${version.replace(".", "")}-${crypto.randomUUID().slice(0, 8)}`,
          serviceName: "db",
          appRoot,
          service: {
            type: family,
            image: `${family}:${version}`,
            cnf: input.cnf,
            ...(input.serverFile === undefined ? {} : { configFiles: { server: "config/my.cnf" } }),
          },
          source: "database-cnf.integration.test",
        });
        const app = yield* acquireLiveApp({ plan: withExtraArgs(plan, input.extraArgs ?? []), socketPath });
        const values = yield* execUntil({
          app,
          service: "db",
          command: [
            "sh",
            "-c",
            `MYSQL_PWD="$MYSQL_PASSWORD" exec ${family} -h 127.0.0.1 -u "$MYSQL_USER" --default-character-set=utf8mb4 -N -B -r -e "$1"`,
            "sh",
            `SELECT ${input.select.map((name) => `@@GLOBAL.${name}`).join(" UNION ALL SELECT ")}`,
          ],
          accept: (result) => result.exitCode === 0,
          timeoutMs: 150_000,
        });
        const daemon = family === "mysql" ? "mysqld" : "mariadbd";
        const defaults = yield* app.exec("db", [daemon, "--print-defaults"]);
        return { values: values.stdout.replace(/\n$/u, "").split("\n"), defaults: defaults.stdout };
      }),
    ),
  );

const live = describe.skipIf(resolveLiveProviderSocket() === undefined);

live("cnf settings through real database servers", () => {
  test.each(DATABASES)(
    "$family $version reads every value literally, after configFiles.server and the image's own files",
    async (database) => {
      // Given: a server file that sets the same options and turns binary logging on.
      const variable = TEXT_VARIABLE[database.family];
      const [imageOption, imageValue] = IMAGE_DEFAULT[database.family];
      // When
      const observed = await observe(database, {
        cnf: {
          ...corpus,
          max_connections: 122,
          sql_mode: "",
          [variable]: TRICKY,
          log_bin: false,
          [imageOption]: imageValue,
        },
        serverFile:
          "[mysqld]\nmax_connections = 111\nwait_timeout = 222\nsql_mode = ANSI\nlog_bin = from-file\n",
        select: ["max_connections", "wait_timeout", "sql_mode", variable, "log_bin", imageOption],
      });
      // Then: cnf wins where both set an option, and the file keeps the rest.
      expect(observed.values).toEqual(["122", "222", "", TRICKY, "0", String(imageValue)]);
      const written = CORPUS.map(([, expected], index) => `--${corpusKey(index)}=${expected}`).join(" ");
      expect(observed.defaults).toContain(` ${written} --max_connections=122 `);
    },
    240_000,
  );

  test.each(DATABASES)(
    "$family $version turns binary logging on, and extraArgs win",
    async (database) => {
      // Given / When
      const observed = await observe(database, {
        cnf: { log_bin: true, max_connections: 122, thread_cache_size: 7 },
        extraArgs: ["--max-connections=133"],
        select: ["log_bin", "log_bin_basename", "max_connections", "thread_cache_size"],
      });
      // Then
      expect(observed.values).toEqual(["1", "/var/lib/mysql/binlog", "133", "7"]);
    },
    240_000,
  );

  test.each(
    [
      { family: "mysql" as const, version: "8.4" },
      { family: "mariadb" as const, version: "11.4" },
    ].flatMap((database) => [
      { ...database, cnf: { "log-bin": "audit" }, basename: "audit" },
      { ...database, cnf: { loose_log_bin: true }, basename: "binlog" },
    ]),
  )(
    "$family $version logs under the name $cnf means",
    async ({ cnf, basename, ...database }) => {
      // Given / When
      const observed = await observe(database, { cnf, select: ["log_bin", "log_bin_basename"] });
      // Then
      expect(observed.values).toEqual(["1", `/var/lib/mysql/${basename}`]);
    },
    240_000,
  );

  type ServerOptions = {
    readonly cnf?: Readonly<Record<string, number>>;
    readonly serverFile?: string;
    readonly extraArgs?: ReadonlyArray<string>;
  };
  const MYSQL_TAGS = [...MYSQL_VERSIONS, "8.0.36"];
  const FIRST_STARTS: ReadonlyArray<
    Database & { readonly route: string; readonly refused: ServerOptions; readonly corrected: ServerOptions }
  > = [
    ...[...DATABASES, { family: "mysql" as const, version: "8.0.36" }].map((database) => ({
      ...database,
      route: "cnf",
      refused: { cnf: { no_such_option: 5 } },
      corrected: { cnf: { max_connections: 122 } },
    })),
    ...MYSQL_TAGS.map((version) => ({
      family: "mysql" as const,
      version,
      route: "configFiles.server",
      refused: { serverFile: "[mysqld]\nno_such_option=5\n" },
      corrected: { serverFile: "[mysqld]\nmax_connections=122\n" },
    })),
    ...MYSQL_VERSIONS.map((version) => ({
      family: "mysql" as const,
      version,
      route: "extraArgs",
      refused: { extraArgs: ["--no_such_option=5"] },
      corrected: { extraArgs: ["--max-connections=122"] },
    })),
  ];

  test.each(FIRST_STARTS)(
    "$family $version starts once an option in $route that its first start refused is corrected",
    async ({ family, version, refused, corrected }) => {
      const slug = `cnf${family}${version.replaceAll(".", "")}-${crypto.randomUUID().slice(0, 8)}`;
      const recovered = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const socketPath = resolveLiveProviderSocket()?.socketPath;
            if (socketPath === undefined) throw new Error("a live provider socket is required");
            const appRoot = yield* acquireTempAppRoot("lando-database-cnf-");
            const planWith = Effect.fnUntraced(function* ({ cnf, serverFile, extraArgs }: ServerOptions) {
              if (serverFile !== undefined) yield* writeFixture(appRoot, "config/my.cnf", serverFile);
              const plan = yield* composeCatalogConfigPlan({
                serviceType: SERVICE_TYPES[family],
                slug,
                serviceName: "db",
                appRoot,
                service: {
                  type: family,
                  image: `${family}:${version}`,
                  ...(cnf === undefined ? {} : { cnf }),
                  ...(serverFile === undefined ? {} : { configFiles: { server: "config/my.cnf" } }),
                  ...(extraArgs === undefined ? {} : { extraArgs }),
                },
                source: "database-cnf.integration.test",
              });
              return extraArgs === undefined ? plan : withExtraArgs(plan, extraArgs);
            });
            // Given: a new database whose first start names the option it refuses.
            const app = yield* acquireLiveApp({ plan: yield* planWith(refused), socketPath });
            yield* Effect.suspend(() => app.diagnose?.("db") ?? Effect.succeed("")).pipe(
              Effect.repeat({
                schedule: Schedule.spaced("250 millis"),
                until: (report) =>
                  report.startsWith("state=exited") && report.includes("unknown variable 'no_such_option=5'"),
              }),
              Effect.timeout("60 seconds"),
            );
            // When: only the option changes; the data volume stays.
            const next = yield* planWith(corrected);
            yield* defaultLiveAppLifecycle.bringDown(app.plan, app.api, {});
            yield* defaultLiveAppLifecycle.bringUp(next, app.api);
            return yield* execUntil({
              app,
              service: "db",
              command: [
                "sh",
                "-c",
                `MYSQL_PWD="$MYSQL_PASSWORD" exec ${family} -h 127.0.0.1 -u "$MYSQL_USER" -N -B -e "SELECT @@max_connections"`,
              ],
              accept: (result) => result.exitCode === 0,
              timeoutMs: 150_000,
            });
          }),
        ),
      );
      // Then
      expect(recovered.stdout.trim()).toBe("122");
    },
    240_000,
  );
});
