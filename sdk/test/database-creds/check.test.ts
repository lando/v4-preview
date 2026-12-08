import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DATABASE_LOCAL_CHECK_TIMEOUT_MS,
  classifyDatabaseClientResult,
  databaseClientEnvironment,
  databaseLocalCheck,
  databaseServerStarting,
  mysqlFamilyToolArgv,
} from "@lando/sdk/database-creds";
import {
  DatabaseClientCheckResult,
  DatabaseClientCheckState,
  DatabaseClientCreds,
  DatabaseLocalCheck,
  JSON_SCHEMA_NAMES,
  getJsonSchema,
  publicSchemaMetadataIndex,
} from "@lando/sdk/schema";
import { Schema } from "effect";

const fixture = (family: string, name: string): string =>
  readFileSync(join(import.meta.dir, "fixtures", family, `${name}.stderr.txt`), "utf8").trimEnd();

describe("database client result classification", () => {
  test.each([
    ["mariadb", "wrong-password", 1, "rejected"],
    ["mariadb", "root-wrong-password", 1, "rejected"],
    ["mariadb", "missing-database", 1, "database-missing"],
    ["mariadb", "missing-client", 127, "unverified"],
    ["mariadb", "timeout", 1, "unverified"],
    ["mysql", "wrong-password", 1, "rejected"],
    ["mysql", "missing-database", 1, "database-missing"],
    ["mysql", "missing-client", 127, "unverified"],
    ["postgres", "wrong-password", 2, "rejected"],
    ["postgres", "missing-database", 2, "database-missing"],
    ["postgres", "connection-refused", 2, "unverified"],
    ["postgres", "missing-client", 127, "unverified"],
    ["mongodb", "wrong-password", 1, "rejected"],
    ["mongodb", "dead-port", 1, "unverified"],
    ["mongodb", "missing-client", 127, "unverified"],
    ["mssql", "wrong-password", 1, "rejected"],
    ["mssql", "missing-database", 1, "database-missing"],
    ["mssql", "dead-port", 1, "unverified"],
  ] as const)("classifies %s %s (exit %i) as %s", (family, name, exitCode, expected) => {
    // Given the exact stderr captured from the official image.
    const stderr = fixture(family, name);
    // When
    const state = classifyDatabaseClientResult(family, { exitCode, stderr });
    // Then
    expect(state).toBe(expected);
  });

  test("accepts a zero exit even when the client printed a TLS warning", () => {
    expect(
      classifyDatabaseClientResult("mariadb", { exitCode: 0, stderr: fixture("mariadb", "success") }),
    ).toBe("accepted");
  });

  test("never reports a rejection for unrecognized client output", () => {
    expect(
      classifyDatabaseClientResult("mysql", {
        exitCode: 1,
        stderr: "ERROR 2013 (HY000): Lost connection to MySQL server during query",
      }),
    ).toBe("unverified");
  });

  test.each([
    // The two inputs from issue #3070: a quoted login carrying database-missing wording.
    [
      "mysql",
      "ERROR 1045 (28000): Access denied for user 'app to database x'@'localhost' (using password: YES)",
      "rejected",
    ],
    [
      "postgres",
      'FATAL: password authentication failed for user "a" database "b" does not exist"',
      "rejected",
    ],
    // A rejected login named after the database-missing condition, per family.
    [
      "mariadb",
      "WARNING: option --ssl-verify-server-cert is disabled, because of an insecure passwordless login.\nERROR 1045 (28000): Access denied for user 'Unknown database x'@'127.0.0.1' (using password: YES)",
      "rejected",
    ],
    [
      "postgres",
      'psql: error: connection to server at "127.0.0.1", port 5432 failed: FATAL:  password authentication failed for user "database "x" does not exist"',
      "rejected",
    ],
    [
      "mssql",
      `Sqlcmd: Error: Microsoft ODBC Driver 18 for SQL Server : Login failed for user 'Cannot open database "x" requested by the login. The login failed.'..`,
      "rejected",
    ],
    // A missing database named after the rejection condition, per family.
    [
      "mysql",
      "ERROR 1049 (42000): Unknown database 'ERROR 1045 (28000): Access denied (using password: YES)'",
      "database-missing",
    ],
    [
      "postgres",
      'psql: error: connection to server at "127.0.0.1", port 5432 failed: FATAL:  database "password authentication failed for user "x"" does not exist',
      "database-missing",
    ],
    [
      "mssql",
      `Sqlcmd: Error: Microsoft ODBC Driver 18 for SQL Server : Cannot open database "Login failed for user 'sa'" requested by the login. The login failed..`,
      "database-missing",
    ],
    // psql 12-13 and psql 11 and older, as custom images may still ship them.
    ["postgres", 'psql: error: FATAL:  password authentication failed for user "app"', "rejected"],
    ["postgres", 'psql: FATAL:  database "app" does not exist', "database-missing"],
    // A condition named only inside another diagnostic proves nothing.
    [
      "postgres",
      'psql: error: connection to server at "127.0.0.1", port 5499 failed: Connection refused for user "FATAL:  password authentication failed for user "',
      "unverified",
    ],
    [
      "mongodb",
      "MongoNetworkError: connect ECONNREFUSED MongoServerError: Authentication failed.",
      "unverified",
    ],
    [
      "mssql",
      "Sqlcmd: Error: Microsoft ODBC Driver 18 for SQL Server : Login timeout expired for 'Login failed for user 'sa''.",
      "unverified",
    ],
  ] as const)("classifies %s output from its diagnostic head: %s", (family, stderr, expected) => {
    expect(classifyDatabaseClientResult(family, { exitCode: 1, stderr })).toBe(expected);
  });

  test.each([
    [
      "Msg 18456, Level 14, State 1, Server db, Line 1\nLogin failed for user 'Cannot open database'.",
      "rejected",
    ],
    [
      'Msg 4060, Level 11, State 1, Server db, Line 1\nCannot open database "Login failed for user" requested by the login. The login failed.',
      "database-missing",
    ],
  ] as const)("classifies a sqlcmd server message by its number: %s", (stderr, expected) => {
    expect(classifyDatabaseClientResult("mssql", { exitCode: 1, stderr })).toBe(expected);
  });

  // Message text follows the SQL Server templates for errors 922 and 18401.
  test.each([
    [
      "Sqlcmd: Error: Microsoft ODBC Driver 18 for SQL Server : Login failed for user 'sa'. Reason: Server is in script upgrade mode. Only administrator can connect at this time..",
      true,
      "unverified",
    ],
    [
      "Sqlcmd: Error: Microsoft ODBC Driver 18 for SQL Server : Database 'appdb' is being recovered. Waiting until recovery is finished..\nSqlcmd: Error: Microsoft ODBC Driver 18 for SQL Server : Login failed for user 'sa'..",
      true,
      "unverified",
    ],
    [
      "Msg 922, Level 14, State 1, Server db, Line 1\nDatabase 'appdb' is being recovered. Waiting until recovery is finished.",
      true,
      "unverified",
    ],
    [
      "2026-12-08 00:24:05.06 Logon       Error: 18401, Severity: 14, State: 1.\n2026-12-08 00:24:05.06 Logon       Login failed for user 'sa'. Reason: Server is in script upgrade mode. Only administrator can connect at this time. [CLIENT: 127.0.0.1]",
      true,
      "unverified",
    ],
    // A login or database named after a startup reason is still an ordinary diagnostic.
    [
      "Sqlcmd: Error: Microsoft ODBC Driver 18 for SQL Server : Login failed for user 'x'. Reason: Server is in script upgrade mode. Only administrator can connect at this time.'..",
      false,
      "rejected",
    ],
    [
      `Sqlcmd: Error: Microsoft ODBC Driver 18 for SQL Server : Cannot open database "Database 'x' is being recovered. Waiting until recovery is finished." requested by the login. The login failed..`,
      false,
      "database-missing",
    ],
  ] as const)("recognizes a SQL Server that is still starting: %s", (stderr, starting, state) => {
    expect(databaseServerStarting("mssql", { exitCode: 1, stderr })).toBe(starting);
    expect(classifyDatabaseClientResult("mssql", { exitCode: 1, stderr })).toBe(state);
  });

  test.each([
    [
      'psql: error: connection to server at "127.0.0.1", port 5432 failed: FATAL:  the database system is starting up',
      true,
    ],
    [
      'psql: error: connection to server on socket "/var/run/postgresql/.s.PGSQL.5432" failed: FATAL:  the database system is not yet accepting connections\nDETAIL:  Consistent recovery state has not been yet reached.',
      true,
    ],
    ["FATAL:  the database system is in recovery mode", true],
    // psql 12-13 and psql 11 and older print the server message right after their own prefix.
    ["psql: error: FATAL:  the database system is starting up", true],
    ["psql: FATAL:  the database system is starting up", true],
    // A database named after the startup message is still a missing database.
    [
      'psql: error: connection to server at "127.0.0.1", port 5432 failed: FATAL:  database "the database system is starting up" does not exist',
      false,
    ],
  ] as const)("recognizes a PostgreSQL server that is still starting: %s", (stderr, starting) => {
    expect(databaseServerStarting("postgres", { exitCode: 2, stderr })).toBe(starting);
    expect(classifyDatabaseClientResult("postgres", { exitCode: 2, stderr })).toBe(
      starting ? "unverified" : "database-missing",
    );
  });

  test("a captured wrong password is not a starting server", () => {
    expect(databaseServerStarting("mssql", { exitCode: 1, stderr: fixture("mssql", "wrong-password") })).toBe(
      false,
    );
  });

  test("classifies the SQL Server startup log tail, not only sqlcmd stderr", () => {
    expect(
      classifyDatabaseClientResult("mssql", {
        exitCode: 1,
        stderr: fixture("mssql", "login-errorlog-tail"),
      }),
    ).toBe("rejected");
  });
});

describe("local connection check shape", () => {
  test("bounds every family with a connect timeout and one non-interactive query", () => {
    // Given
    const creds = { user: "lando", password: "secret", database: "appdb", port: 43210 };
    // When / Then
    for (const family of ["mysql", "mariadb", "postgres", "mongodb", "mssql"] as const) {
      const check = databaseLocalCheck(family, creds);
      expect(check.timeoutMs).toBe(DATABASE_LOCAL_CHECK_TIMEOUT_MS);
      expect(check.argv.join(" ")).not.toContain("secret");
    }
  });

  test("uses the MariaDB-only client TLS flag and explicit loopback TCP", () => {
    const creds = { user: "lando", password: "secret", database: "appdb", port: 43210 };
    expect(databaseLocalCheck("mariadb", creds).argv).toEqual(
      mysqlFamilyToolArgv("mariadb", "client", [
        "-h",
        "127.0.0.1",
        "-P",
        "43210",
        "-u",
        "lando",
        "--skip-ssl-verify-server-cert",
        "--connect-timeout=3",
        "-D",
        "appdb",
        "-N",
        "-B",
        "-e",
        "SELECT 1",
      ]),
    );
    expect(databaseLocalCheck("mysql", creds).argv).not.toContain("--skip-ssl-verify-server-cert");
  });

  test("checks Postgres over the container's own address with a connect timeout and never prompts", () => {
    const check = databaseLocalCheck("postgres", {
      user: "lando",
      password: { _tag: "SecretRef", reference: "DATABASE" },
      database: "appdb",
      port: 5433,
    });
    expect(check.argv.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(check.argv[2]).toContain("hostname -i");
    expect(check.argv[2]).toContain(
      'psql -h "${host:-127.0.0.1}" -p "$1" -U "$2" -d "$3" -w -X -tAc "SELECT 1"',
    );
    expect(check.argv.slice(3)).toEqual(["lando-db-check", "5433", "lando", "appdb"]);
    expect(check.environment).toEqual({
      PGPASSWORD: { _tag: "SecretRef", reference: "DATABASE" },
      PGCONNECT_TIMEOUT: "3",
    });
  });

  test("runs mongosh with a disposable HOME and bounded server selection", () => {
    const check = databaseLocalCheck("mongodb", {
      user: "a@b",
      password: "p:/?#'!",
      database: "d b",
      port: 47017,
    });
    const script = check.argv[2] ?? "";
    expect(check.argv.slice(0, 2)).toEqual(["bash", "-ec"]);
    expect(script).toContain("mktemp -d");
    expect(script).toContain("trap 'rm -rf");
    expect(check.environment.MONGO_URI).toBe(
      "mongodb://a%40b:p%3A%2F%3F%23%27%21@127.0.0.1:47017/d%20b?authSource=admin&directConnection=true&serverSelectionTimeoutMS=3000&connectTimeoutMS=3000&socketTimeoutMS=3000",
    );
    expect(script).not.toContain("p:/?#'!");
  });

  test("checks SQL Server with a login timeout and the configured database", () => {
    const check = databaseLocalCheck("mssql", {
      user: "sa",
      password: "app-secret",
      database: "appdb",
      port: 14330,
      rootPassword: "root-secret",
    });
    expect(check.argv).toEqual([
      "/opt/mssql-tools18/bin/sqlcmd",
      "-S",
      "127.0.0.1,14330",
      "-U",
      "sa",
      "-C",
      "-b",
      "-r1",
      "-d",
      "appdb",
      "-l",
      "3",
      "-t",
      "5",
      "-Q",
      "SELECT 1",
    ]);
    expect(check.environment).toEqual({
      SQLCMDPASSWORD: "root-secret",
      SA_PASSWORD: "root-secret",
      MSSQL_SA_PASSWORD: "root-secret",
    });
  });

  test.each(["mysql", "mariadb", "postgres", "mssql"] as const)(
    "projects %s password bindings without resolving them",
    (family) => {
      const password = { _tag: "SecretRef", reference: "DATABASE" } as const;
      const env = databaseClientEnvironment(family, { user: "sa", password, database: "db", port: 43210 });
      expect(Object.values(env)).toContainEqual(password);
    },
  );

  test("keeps generated client environments separate from the bounded check", () => {
    const creds = { user: "lando", password: "secret", database: "appdb", port: 3306 };
    expect(databaseClientEnvironment("mysql", creds)).toEqual({ MYSQL_PWD: "secret" });
    expect(databaseClientEnvironment("mongodb", creds).MONGO_URI).toBe(
      "mongodb://lando:secret@127.0.0.1:3306/appdb?authSource=admin",
    );
  });
});

describe("public credential check contracts", () => {
  test("every contract is an Effect Schema with one owner for the state vocabulary", () => {
    // Given the public schemas, When each shape is decoded, Then the contract values exist at runtime.
    expect(Schema.is(DatabaseClientCheckState)("rejected")).toBe(true);
    expect(Schema.is(DatabaseClientCheckState)("probably")).toBe(false);
    expect(
      classifyDatabaseClientResult("mariadb", { exitCode: 1, stderr: fixture("mariadb", "wrong-password") }),
    ).toBe("rejected");
    expect(Schema.decodeUnknownSync(DatabaseClientCheckResult)({ exitCode: 2, stderr: "denied" })).toEqual({
      exitCode: 2,
      stderr: "denied",
    });
    expect(
      Schema.decodeUnknownSync(DatabaseClientCreds)({
        user: "lando",
        password: "secret",
        database: "appdb",
        port: 3306,
      }),
    ).toMatchObject({ port: 3306 });
    expect(
      Schema.decodeUnknownSync(DatabaseLocalCheck)({
        argv: ["psql", "-c", "SELECT 1"],
        environment: { PGPASSWORD: "secret" },
        timeoutMs: DATABASE_LOCAL_CHECK_TIMEOUT_MS,
      }).timeoutMs,
    ).toBe(DATABASE_LOCAL_CHECK_TIMEOUT_MS);
    expect(
      Schema.decodeUnknownSync(DatabaseLocalCheck)({
        argv: [],
        environment: {},
        timeoutMs: 1,
      }),
    ).toBeDefined();
  });
});

const PUBLIC_DATABASE_CHECK_SCHEMAS = [
  "DatabaseClientCreds",
  "DatabaseClientCheckState",
  "DatabaseClientCheckResult",
  "DatabaseLocalCheck",
] as const;

describe.each(PUBLIC_DATABASE_CHECK_SCHEMAS)("%s public schema", (name) => {
  test("is registered as a documented public schema", () => {
    // Given the public schema registry, When this contract is looked up, Then it is published.
    expect(JSON_SCHEMA_NAMES).toContain(name);
    const metadata = publicSchemaMetadataIndex.find((entry) => entry.id === name);
    expect(metadata?.description.trim().length ?? 0, name).toBeGreaterThan(0);
    expect(getJsonSchema(name)).toBeDefined();
  });
});
