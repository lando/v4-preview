// allow: SIZE_OK — Declarative family switches keep client commands and dump policies together; streaming mechanics live in separate modules.
import {
  DATABASE_FAMILY_LOCAL_CLIENT_ARGS,
  type DatabaseFamily,
  type MysqlFamily,
  mysqlFamilyToolArgv,
  mysqlFamilyToolNames,
  mysqlFamilyToolShellWord,
  quoteMysqlIdentifier,
  quotePostgresIdentifier,
} from "@lando/sdk/database-creds";
import { type DumpAdjuster, type MysqlDumpTarget, makeMysqlDumpAdjuster } from "./dump-adjustments.ts";
import {
  type DumpCompletenessRule,
  mongoDumpCompleteness,
  textDumpCompleteness,
} from "./dump-completeness.ts";
import { mssqlClient, mssqlResetCommand, mssqlRestoreCommand } from "./mssql.ts";
import { MYSQL_SERVER_QUERY } from "./mysql-collations.ts";

export type SqlFamily = DatabaseFamily;

export const dumpCompleteness = (family: SqlFamily): DumpCompletenessRule | undefined => {
  switch (family) {
    case "mysql":
    case "mariadb":
      return textDumpCompleteness({
        header: /^-- (?:MySQL|MariaDB) dump /mu,
        complete: /(?:^|\n)-- Dump completed(?: on [^\n]*)?\r?$/u,
      });
    case "postgres":
      return textDumpCompleteness({
        header: /^-- PostgreSQL database dump\r?$/mu,
        complete: /(?:^|\n)--\r?\n-- PostgreSQL database dump complete\r?\n--\r?(?:\n|$)/u,
      });
    case "mongodb":
      return mongoDumpCompleteness;
    case "mssql":
      return undefined;
    default:
      return assertNever(family);
  }
};

/** What an import changes in the target family's dumps; see `dump-adjustments.ts`. */
export const dumpAdjuster = (
  family: SqlFamily,
  target?: MysqlDumpTarget | undefined,
): DumpAdjuster | undefined => {
  switch (family) {
    case "mysql":
    case "mariadb":
      return makeMysqlDumpAdjuster(family, target);
    case "postgres":
    case "mongodb":
    case "mssql":
      return undefined;
    default:
      return assertNever(family);
  }
};

/**
 * Import clients refuse the client commands a dump could use to reach the container (`\!`,
 * `source`, `tee`, `pager`). `--loose-` makes a client too old for an option warn and go on.
 * They also send comments: a client that strips them takes a comment inside a version comment out up to
 * the next one, and with it the code between two comments in a dumped trigger.
 * MariaDB's client otherwise prints the statement that failed, which can be megabytes of the user's data.
 */
const IMPORT_CLIENT_OPTIONS = {
  mysql: ["--comments", "--loose-system-command=OFF", "--loose-commands=OFF"],
  mariadb: ["--comments", "--loose-sandbox", "--loose-print-query-on-error=OFF"],
} as const satisfies Record<MysqlFamily, ReadonlyArray<string>>;

export type SqlCommandCreds = {
  readonly user: string;
  readonly database: string;
  readonly port: number;
};

const SQL_FAMILIES = {
  mysql: "mysql",
  mariadb: "mariadb",
  postgres: "postgres",
  postgresql: "postgres",
  mongodb: "mongodb",
  mongo: "mongodb",
  mssql: "mssql",
} as const;

type SqlFamilyKey = keyof typeof SQL_FAMILIES;

const isSqlFamilyKey = (value: string): value is SqlFamilyKey => Object.hasOwn(SQL_FAMILIES, value);

const assertNever = (value: never): never => {
  throw new Error(`unexpected SQL family: ${String(value)}`);
};

export const familyFromServiceType = (type: string): SqlFamily | undefined => {
  const separator = type.indexOf(":");
  const prefix = separator === -1 ? type : type.slice(0, separator);
  return isSqlFamilyKey(prefix) ? SQL_FAMILIES[prefix] : undefined;
};

export const isSqlServiceType = (type: string): boolean => familyFromServiceType(type) !== undefined;

const mysqlClient = (
  family: MysqlFamily,
  creds: SqlCommandCreds,
  extra: ReadonlyArray<string>,
): ReadonlyArray<string> =>
  mysqlFamilyToolArgv(family, "client", [
    "-h",
    "127.0.0.1",
    "-P",
    String(creds.port),
    "-u",
    creds.user,
    ...DATABASE_FAMILY_LOCAL_CLIENT_ARGS[family],
    ...extra,
  ]);

/**
 * psql and pg_dump read a `-d` value holding `=` or a URI prefix as a connection string, so such a
 * name goes in as a quoted `dbname` setting, which libpq never expands a second time.
 */
const postgresDatabaseArgument = (database: string): string =>
  database.includes("=") || /^postgres(?:ql)?:\/\//u.test(database)
    ? `dbname='${database.replaceAll(/['\\]/gu, "\\$&")}'`
    : database;

const postgresClient = (creds: SqlCommandCreds, extra: ReadonlyArray<string>): ReadonlyArray<string> => [
  "psql",
  "-X",
  "-v",
  "ON_ERROR_STOP=on",
  "-p",
  String(creds.port),
  "-U",
  creds.user,
  "-d",
  postgresDatabaseArgument(creds.database),
  ...extra,
];

const quoteShell = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

const mongoTool = (program: string, extra: string): ReadonlyArray<string> => [
  "bash",
  "-c",
  `exec 3< <(mongosh --nodb --quiet --eval 'print(JSON.stringify({uri:process.env.MONGO_URI}))' </dev/null); exec ${program} --config=/dev/fd/3 ${extra}`,
];

const mongoShell = (extra: string): ReadonlyArray<string> => [
  "mongosh",
  "--nodb",
  "--quiet",
  "--eval",
  "db=connect(process.env.MONGO_URI)",
  "--eval",
  extra,
];

export const dumpCommand = (
  family: Exclude<SqlFamily, "mssql">,
  creds: SqlCommandCreds,
): ReadonlyArray<string> => {
  switch (family) {
    case "mysql":
    case "mariadb":
      // MySQL 9.7 dumps server-wide policies even for one database. Older clients warn
      // even with --loose-, so ask the actual tool in the same container invocation.
      return [
        "sh",
        "-c",
        `tool=${mysqlFamilyToolShellWord(family, "dump")}
help=$("$tool" --no-defaults --help) || exit $?
case "$help" in
  *"  --masking-policies "*) set -- --skip-masking-policies "$@" ;;
esac
exec "$tool" "$@"`,
        mysqlFamilyToolNames(family, "dump")[0],
        "-h",
        "127.0.0.1",
        "-P",
        String(creds.port),
        "-u",
        creds.user,
        ...DATABASE_FAMILY_LOCAL_CLIENT_ARGS[family],
        "--single-transaction",
        "--quick",
        // mariadb-dump aborts on a row larger than its packet limit; 1G is the protocol maximum.
        "--max-allowed-packet=1G",
        ...(family === "mysql" ? ["--set-gtid-purged=OFF"] : []),
        "--no-tablespaces",
        // Preserve the native preamble even when client option files suppress it.
        "--skip-compact",
        "--comments",
        "--set-charset",
        "--routines",
        "--",
        creds.database,
      ];
    case "postgres":
      return [
        "pg_dump",
        "--clean",
        "--if-exists",
        "--no-owner",
        "--no-acl",
        "-p",
        String(creds.port),
        "-U",
        creds.user,
        "-d",
        postgresDatabaseArgument(creds.database),
      ];
    case "mongodb":
      return mongoTool("mongodump --archive", `--db=${quoteShell(creds.database)}`);
    default:
      return assertNever(family);
  }
};

export const loadCommand = (
  family: SqlFamily,
  creds: SqlCommandCreds,
  sourceDatabase?: string,
): ReadonlyArray<string> => {
  switch (family) {
    case "mysql":
    case "mariadb":
      return mysqlClient(family, creds, [...IMPORT_CLIENT_OPTIONS[family], "--", creds.database]);
    case "postgres":
      return postgresClient(creds, []);
    case "mongodb":
      return mongoTool(
        "mongorestore --archive",
        sourceDatabase === undefined
          ? `--nsInclude=${quoteShell(`${creds.database}.*`)}`
          : `--nsInclude=${quoteShell(`${sourceDatabase}.*`)} --nsFrom=${quoteShell(`${sourceDatabase}.*`)} --nsTo=${quoteShell(`${creds.database}.*`)}`,
      );
    case "mssql":
      return mssqlRestoreCommand(creds.database, creds.port);
    default:
      return assertNever(family);
  }
};

// Keep the catalog lookup by schema, but don't let a case-insensitive metadata collation
// match a different database on a server where schema names are case-sensitive.
const mysqlHasObject = (kind: "table" | "routine" | "event") =>
  `EXISTS (SELECT 1 FROM information_schema.${kind}s WHERE ${kind}_schema=DATABASE() ` +
  `AND (@@lower_case_table_names <> 0 OR ${kind}_schema=CAST(DATABASE() AS BINARY)))`;

const MYSQL_OCCUPANCY_QUERY =
  `SELECT ${mysqlHasObject("table")} OR ${mysqlHasObject("routine")} OR ${mysqlHasObject("event")} ` +
  "FROM DUAL WHERE DATABASE() IS NOT NULL";

// Object OIDs are local to each catalog. Match both parts of the address when
// excluding extension members, even when the extension lives in a user schema.
const POSTGRES_OCCUPANCY_QUERY = `SELECT EXISTS (
  SELECT 1 FROM (
    SELECT 'pg_catalog.pg_class'::regclass AS classid, oid AS objid, relnamespace AS nsp
    FROM pg_catalog.pg_class WHERE relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
    UNION ALL
    SELECT 'pg_catalog.pg_proc'::regclass, oid, pronamespace FROM pg_catalog.pg_proc
  ) obj
  JOIN pg_catalog.pg_namespace n ON n.oid = obj.nsp
  WHERE n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
    AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_depend d
      WHERE d.classid = obj.classid AND d.objid = obj.objid AND d.deptype = 'e'
    )
)::int`;

export const countCommand = (family: SqlFamily, creds: SqlCommandCreds): ReadonlyArray<string> => {
  switch (family) {
    case "mysql":
    case "mariadb":
      return mysqlClient(family, creds, ["-D", creds.database, "-N", "-e", MYSQL_OCCUPANCY_QUERY]);
    case "postgres":
      return postgresClient(creds, ["-tAc", POSTGRES_OCCUPANCY_QUERY]);
    case "mongodb":
      return mongoShell("db.getCollectionNames().length");
    case "mssql":
      return mssqlClient(creds.port, [
        "-d",
        creds.database,
        "-Q",
        "SELECT COUNT(*) FROM sys.tables",
        "-h",
        "-1",
      ]);
    default:
      return assertNever(family);
  }
};

export const readinessCommand = (family: SqlFamily, creds: SqlCommandCreds): ReadonlyArray<string> => {
  switch (family) {
    case "mysql":
    case "mariadb":
      return mysqlClient(family, creds, ["-D", creds.database, "-N", "-e", "SELECT 1"]);
    case "postgres":
      return postgresClient(creds, ["-tAc", "SELECT 1"]);
    case "mongodb":
    case "mssql":
      return countCommand(family, creds);
    default:
      return assertNever(family);
  }
};

/** Asks the server an import goes to what it supports, as the load client connects to it. */
export const mysqlServerCommand = (family: MysqlFamily, creds: SqlCommandCreds): ReadonlyArray<string> =>
  mysqlClient(family, creds, ["-N", "-B", "-e", MYSQL_SERVER_QUERY]);

export const mysqlDatabaseDefaultsCommand = (
  family: MysqlFamily,
  creds: SqlCommandCreds,
): ReadonlyArray<string> =>
  mysqlClient(family, creds, [
    "-D",
    creds.database,
    "-N",
    "-B",
    "-e",
    "SELECT @@session.character_set_database, @@session.collation_database",
  ]);

export const versionCommand = (family: SqlFamily, creds: SqlCommandCreds): ReadonlyArray<string> => {
  switch (family) {
    case "mysql":
    case "mariadb":
      return mysqlClient(family, creds, ["-N", "-B", "-e", "SELECT VERSION()"]);
    case "postgres":
      return postgresClient(creds, ["-tAc", "SHOW server_version"]);
    case "mongodb":
      return mongoShell("print(db.version())");
    case "mssql":
      return mssqlClient(creds.port, [
        "-d",
        "master",
        "-h",
        "-1",
        "-W",
        "-Q",
        "SET NOCOUNT ON; SELECT CONVERT(varchar(128), SERVERPROPERTY('ProductVersion'))",
      ]);
    default:
      return assertNever(family);
  }
};

const FAMILY_MARKERS = {
  mysql: /mysql/iu,
  mariadb: /mariadb/iu,
  postgres: /postgres(?:ql)?/iu,
  mongodb: /mongo(?:db)?/iu,
  mssql: /(?:microsoft sql server|mssql)/iu,
} as const satisfies Record<SqlFamily, RegExp>;

export const parseObservedVersion = (family: SqlFamily, stdout: string): string | undefined => {
  const version = stdout.trim();
  if (
    version.length === 0 ||
    version.length > 128 ||
    version.includes("\n") ||
    version.includes("\r") ||
    !/^\d+(?:\.\d+)+(?:[ +()A-Za-z0-9._~:-]*)$/u.test(version)
  ) {
    return undefined;
  }
  if (family === "mariadb" && !FAMILY_MARKERS.mariadb.test(version)) return undefined;
  for (const [candidate, marker] of Object.entries(FAMILY_MARKERS)) {
    if (candidate !== family && marker.test(version)) return undefined;
  }
  return version;
};

export const resetCommand = (family: SqlFamily, creds: SqlCommandCreds): ReadonlyArray<string> => {
  switch (family) {
    case "mysql":
    case "mariadb":
      return mysqlClient(family, creds, [
        "-e",
        `DROP DATABASE IF EXISTS ${quoteMysqlIdentifier(creds.database)}; CREATE DATABASE ${quoteMysqlIdentifier(creds.database)};`,
      ]);
    case "postgres":
      return postgresClient(creds, [
        "-c",
        `DROP SCHEMA public CASCADE; CREATE SCHEMA public; GRANT ALL ON SCHEMA public TO ${quotePostgresIdentifier(creds.user)};`,
      ]);
    case "mongodb":
      return mongoShell("db.dropDatabase()");
    case "mssql":
      return mssqlResetCommand(creds.database, creds.port);
    default:
      return assertNever(family);
  }
};
