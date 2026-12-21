import {
  DATABASE_FAMILY_LOCAL_CLIENT_ARGS,
  type DatabaseFamily,
  type MysqlFamily,
  mysqlFamilyToolArgv,
  quoteMysqlIdentifier,
  quotePostgresIdentifier,
} from "@lando/sdk/database-creds";
// allow: SIZE_OK — Declarative family switches keep client commands and dump policies together; streaming mechanics live in separate modules.
import {
  type DumpCompletenessRule,
  mongoDumpCompleteness,
  textDumpCompleteness,
} from "./dump-completeness.ts";
import { mssqlClient, mssqlResetCommand, mssqlRestoreCommand } from "./mssql.ts";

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

/**
 * Whether an import drops the sandbox line `mariadb-dump` writes first (see `dump-sandbox.ts`). No
 * MySQL client reads it. MariaDB clients gained `--sandbox` in the release that added the line's `\-`
 * command, so the probe exits 0 only for a client that reads the line.
 */
export const sandboxLineCheck = (
  family: SqlFamily,
):
  | { readonly _tag: "known"; readonly strip: boolean }
  | { readonly _tag: "probe"; readonly command: ReadonlyArray<string> } => {
  switch (family) {
    case "mysql":
      return { _tag: "known", strip: true };
    case "mariadb":
      return { _tag: "probe", command: mysqlFamilyToolArgv(family, "client", ["--sandbox", "--version"]) };
    case "postgres":
    case "mongodb":
    case "mssql":
      return { _tag: "known", strip: false };
    default:
      return assertNever(family);
  }
};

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
      return mysqlFamilyToolArgv(family, "dump", [
        "-h",
        "127.0.0.1",
        "-P",
        String(creds.port),
        "-u",
        creds.user,
        ...DATABASE_FAMILY_LOCAL_CLIENT_ARGS[family],
        "--single-transaction",
        "--quick",
        ...(family === "mysql" ? ["--set-gtid-purged=OFF"] : []),
        "--no-tablespaces",
        "--",
        creds.database,
      ]);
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
      return mysqlClient(family, creds, ["--", creds.database]);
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

export const countCommand = (family: SqlFamily, creds: SqlCommandCreds): ReadonlyArray<string> => {
  switch (family) {
    case "mysql":
    case "mariadb":
      return mysqlClient(family, creds, [
        "-D",
        creds.database,
        "-N",
        "-e",
        "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=DATABASE() AND table_type='BASE TABLE'",
      ]);
    case "postgres":
      return postgresClient(creds, [
        "-tAc",
        "SELECT COUNT(*) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S') AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_' AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_catalog.pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')",
      ]);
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
