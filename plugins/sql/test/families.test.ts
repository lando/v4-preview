import { describe, expect, test } from "bun:test";

import { mysqlFamilyToolArgv } from "@lando/sdk/database-creds";
import { compressionFromExportPath, isGzipPath, isZstdPath } from "../src/compression.ts";
import type { SqlCreds } from "../src/creds.ts";
import {
  type SqlFamily,
  countCommand,
  dumpCommand,
  familyFromServiceType,
  isSqlServiceType,
  loadCommand,
  parseObservedVersion,
  readinessCommand,
  resetCommand,
  versionCommand,
} from "../src/families.ts";
import { mssqlBackupCommand, mssqlBackupServicePath, mssqlPrepareBackupCommand } from "../src/mssql.ts";

const SECRET = "s3cret-pass";
const creds: SqlCreds = {
  user: "alice",
  password: SECRET,
  database: "appdb",
  port: 43210,
  rootPassword: "root-s3cret",
};

const argvHasSecret = (argv: ReadonlyArray<string>): boolean => argv.some((part) => part.includes(SECRET));

describe("familyFromServiceType", () => {
  test("maps the type prefix before the first colon", () => {
    expect(familyFromServiceType("mysql:8.0")).toBe("mysql");
    expect(familyFromServiceType("postgres:16")).toBe("postgres");
    expect(familyFromServiceType("mssql:2022")).toBe("mssql");
  });

  test("maps postgresql and mongo aliases", () => {
    expect(familyFromServiceType("postgresql")).toBe("postgres");
    expect(familyFromServiceType("mongo:7")).toBe("mongodb");
    expect(familyFromServiceType("mongodb")).toBe("mongodb");
    expect(familyFromServiceType("mariadb:11.4")).toBe("mariadb");
  });

  test("returns undefined for unknown types", () => {
    expect(familyFromServiceType("redis:7")).toBeUndefined();
    expect(familyFromServiceType("php")).toBeUndefined();
  });
});

describe("isSqlServiceType", () => {
  test("is true only when the type maps to a family", () => {
    expect(isSqlServiceType("mysql:8.0")).toBe(true);
    expect(isSqlServiceType("redis")).toBe(false);
  });
});

describe("family command builders", () => {
  test.each(["mysql", "mariadb", "postgres", "mssql"] as const)(
    "uses the planned port for every %s client operation",
    (family) => {
      const expected = family === "mssql" ? "localhost,43210" : "43210";
      for (const build of [loadCommand, countCommand, readinessCommand, resetCommand, versionCommand]) {
        expect(build(family, creds)).toContain(expected);
      }
    },
  );
  const families = [
    "mysql",
    "mariadb",
    "postgres",
    "mongodb",
    "mssql",
  ] as const satisfies ReadonlyArray<SqlFamily>;

  test("dumpCommand never puts the password on argv", () => {
    for (const family of families) {
      if (family === "mssql") continue;
      expect(argvHasSecret(dumpCommand(family, creds))).toBe(false);
    }
  });

  test("loadCommand runs the family's client, refusing client commands, and mysql runs mysql directly", () => {
    const flags = ["-h", "127.0.0.1", "-P", "43210", "-u", "alice"];
    expect(loadCommand("mariadb", creds)).toEqual(
      mysqlFamilyToolArgv("mariadb", "client", [
        ...flags,
        "--skip-ssl-verify-server-cert",
        "--default-character-set=utf8mb4",
        "--comments",
        "--loose-sandbox",
        "--loose-print-query-on-error=OFF",
        "--",
        "appdb",
      ]),
    );
    expect(loadCommand("mysql", creds)).toEqual([
      "mysql",
      ...flags,
      "--default-character-set=utf8mb4",
      "--comments",
      "--loose-system-command=OFF",
      "--loose-commands=OFF",
      "--",
      "appdb",
    ]);
  });

  test("loadCommand never puts the password on argv", () => {
    for (const family of families) {
      expect(argvHasSecret(loadCommand(family, creds))).toBe(false);
    }
  });

  test("countCommand never puts the password on argv", () => {
    for (const family of families) {
      expect(argvHasSecret(countCommand(family, creds))).toBe(false);
    }
  });

  test("resetCommand never puts the password on argv", () => {
    for (const family of families) {
      expect(argvHasSecret(resetCommand(family, creds))).toBe(false);
    }
  });

  test("mysql dump uses restore-oriented mysqldump flags without -p", () => {
    expect(dumpCommand("mysql", creds)).toEqual([
      "sh",
      "-c",
      expect.any(String),
      "mysqldump",
      "-h",
      "127.0.0.1",
      "-P",
      "43210",
      "-u",
      "alice",
      "--default-character-set=utf8mb4",
      "--single-transaction",
      "--quick",
      "--max-allowed-packet=1G",
      "--set-gtid-purged=OFF",
      "--no-tablespaces",
      "--skip-compact",
      "--comments",
      "--set-charset",
      "--routines",
      "--",
      "appdb",
    ]);
  });

  test("mariadb dump uses restore-oriented dump flags without GTID", () => {
    expect(dumpCommand("mariadb", creds)).toEqual([
      "sh",
      "-c",
      expect.any(String),
      "mariadb-dump",
      "-h",
      "127.0.0.1",
      "-P",
      "43210",
      "-u",
      "alice",
      "--skip-ssl-verify-server-cert",
      "--default-character-set=utf8mb4",
      "--single-transaction",
      "--quick",
      "--max-allowed-packet=1G",
      "--no-tablespaces",
      "--skip-compact",
      "--comments",
      "--set-charset",
      "--routines",
      "--",
      "appdb",
    ]);
  });

  test("states the loopback TLS choice for mariadb clients only", () => {
    for (const build of [loadCommand, countCommand, resetCommand, versionCommand]) {
      expect(build("mariadb", creds)).toContain("--skip-ssl-verify-server-cert");
      expect(build("mysql", creds)).not.toContain("--skip-ssl-verify-server-cert");
    }
    expect(dumpCommand("mariadb", creds)).toContain("--skip-ssl-verify-server-cert");
    expect(dumpCommand("mysql", creds)).not.toContain("--skip-ssl-verify-server-cert");
  });

  test("postgres dump recreates included objects without source ownership or ACLs", () => {
    expect(dumpCommand("postgres", creds)).toEqual([
      "pg_dump",
      "--clean",
      "--if-exists",
      "--no-owner",
      "--no-acl",
      "-p",
      "43210",
      "-U",
      "alice",
      "-d",
      "appdb",
    ]);
  });

  test("mongodb dump uses MONGO_URI from the environment", () => {
    const argv = dumpCommand("mongodb", creds);
    expect(argv[0]).toBe("bash");
    expect(argv[1]).toBe("-c");
    expect(argv[2]).toContain("mongodump --archive --config=/dev/fd/3");
    expect(argv[2]).toContain("--db='appdb'");
    expect(argvHasSecret(argv)).toBe(false);
  });

  test("mysql load uses mysql -u without -p", () => {
    const argv = loadCommand("mysql", creds);
    expect(argv.slice(argv.indexOf("-u"), argv.indexOf("-u") + 2)).toEqual(["-u", "alice"]);
    expect(argv.filter((part) => /^(?:-p|--password)/u.test(part))).toEqual([]);
  });

  test("postgres load ignores startup files and stops on the first SQL error", () => {
    expect(loadCommand("postgres", creds)).toEqual([
      "psql",
      "-X",
      "-v",
      "ON_ERROR_STOP=on",
      "-p",
      "43210",
      "-U",
      "alice",
      "-d",
      "appdb",
    ]);
  });

  test("mongodb load uses MONGO_URI from the environment", () => {
    const argv = loadCommand("mongodb", creds);
    expect(argv[0]).toBe("bash");
    expect(argv[2]).toContain("mongorestore --archive --config=/dev/fd/3");
    expect(argv[2]).toContain("--nsInclude='appdb.*'");
    expect(argvHasSecret(argv)).toBe(false);
  });

  test("mssql load is sqlcmd without -P", () => {
    const argv = loadCommand("mssql", creds);
    expect(argv.slice(0, 6)).toEqual([
      "/opt/mssql-tools18/bin/sqlcmd",
      "-S",
      "localhost,43210",
      "-U",
      "sa",
      "-C",
    ]);
    expect(argv).not.toContain("-P");
    expect(argv.some((part) => part.includes("WITH REPLACE"))).toBe(true);
  });

  test("mssql backup overwrites an existing bak file", () => {
    const argv = mssqlBackupCommand("appdb", 43210);
    expect(argv).toContain("localhost,43210");
    expect(argv[0]).toBe("/opt/mssql-tools18/bin/sqlcmd");
    expect(argv.some((part) => part.includes("WITH INIT"))).toBe(true);
  });

  test("mssql prepares the server-owned backup directory", () => {
    expect(mssqlPrepareBackupCommand("appdb").slice(-2)).toEqual([
      "/var/opt/mssql/backup",
      "/var/opt/mssql/backup/appdb.bak",
    ]);
  });

  test("countCommand uses family-specific emptiness probes", () => {
    expect(countCommand("mysql", creds)).toEqual([
      "mysql",
      "-h",
      "127.0.0.1",
      "-P",
      "43210",
      "-u",
      "alice",
      "--default-character-set=utf8mb4",
      "-D",
      "appdb",
      "-N",
      "-e",
      expect.stringMatching(/^SELECT EXISTS .*information_schema\.tables WHERE table_schema=DATABASE\(\)/u),
    ]);
    const postgres = countCommand("postgres", creds);
    expect(postgres).toEqual([
      "psql",
      "-X",
      "-v",
      "ON_ERROR_STOP=on",
      "-p",
      "43210",
      "-U",
      "alice",
      "-d",
      "appdb",
      "-tAc",
      expect.stringContaining("FROM pg_catalog.pg_class WHERE relkind IN ('r', 'p', 'v', 'm', 'f', 'S')"),
    ]);
    const query = postgres.at(-1);
    expect(query).toContain("pronamespace FROM pg_catalog.pg_proc");
    expect(query).toContain("n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'");
    expect(query).toContain("d.classid = obj.classid AND d.objid = obj.objid AND d.deptype = 'e'");
    const mongoCount = countCommand("mongodb", creds);
    expect(mongoCount).toEqual([
      "mongosh",
      "--nodb",
      "--quiet",
      "--eval",
      "db=connect(process.env.MONGO_URI)",
      "--eval",
      "db.getCollectionNames().length",
    ]);
    expect(countCommand("mssql", creds)).toEqual([
      "/opt/mssql-tools18/bin/sqlcmd",
      "-S",
      "localhost,43210",
      "-U",
      "sa",
      "-C",
      "-b",
      "-r1",
      "-x",
      "-d",
      "appdb",
      "-Q",
      "SELECT COUNT(*) FROM sys.tables",
      "-h",
      "-1",
    ]);
  });

  test("resetCommand embeds the database name and never -P", () => {
    expect(resetCommand("mysql", creds)).toEqual([
      "mysql",
      "-h",
      "127.0.0.1",
      "-P",
      "43210",
      "-u",
      "alice",
      "--default-character-set=utf8mb4",
      "-e",
      "DROP DATABASE IF EXISTS `appdb`; CREATE DATABASE `appdb`;",
    ]);
    expect(resetCommand("postgres", creds)).toEqual([
      "psql",
      "-X",
      "-v",
      "ON_ERROR_STOP=on",
      "-p",
      "43210",
      "-U",
      "alice",
      "-d",
      "appdb",
      "-c",
      'DROP SCHEMA public CASCADE; CREATE SCHEMA public; GRANT ALL ON SCHEMA public TO "alice";',
    ]);
    const mongoReset = resetCommand("mongodb", creds);
    expect(mongoReset).toEqual([
      "mongosh",
      "--nodb",
      "--quiet",
      "--eval",
      "db=connect(process.env.MONGO_URI)",
      "--eval",
      "db.dropDatabase()",
    ]);
    const mssql = resetCommand("mssql", creds);
    expect(mssql[0]).toBe("/opt/mssql-tools18/bin/sqlcmd");
    expect(mssql).toContain(
      "ALTER DATABASE [appdb] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [appdb]; CREATE DATABASE [appdb];",
    );
    expect(mssql).not.toContain("-P");
  });

  test("mssqlBackupServicePath is the in-service bak path", () => {
    expect(mssqlBackupServicePath("appdb")).toBe("/var/opt/mssql/backup/appdb.bak");
  });
});

describe("dump path helpers", () => {
  test("isGzipPath is true only when the basename ends with .gz, in any case", () => {
    expect(isGzipPath("/tmp/dump.sql.gz")).toBe(true);
    expect(isGzipPath("dump.sql.gz")).toBe(true);
    expect(isGzipPath("dump.SQL.GZ")).toBe(true);
    expect(isGzipPath("dump.gz.sql")).toBe(false);
    expect(isGzipPath("archive.gz/dump.sql")).toBe(false);
  });

  test("isZstdPath is true only when the basename ends with .zst, in any case", () => {
    expect(isZstdPath("/tmp/dump.sql.zst")).toBe(true);
    expect(isZstdPath("dump.sql.zst")).toBe(true);
    expect(isZstdPath("dump.SQL.ZST")).toBe(true);
    expect(isZstdPath("dump.zst.sql")).toBe(false);
    expect(isZstdPath("archive.zst/dump.sql")).toBe(false);
  });

  test("export suffix selects gzip, zstd, or none", () => {
    expect(compressionFromExportPath("database.sql.gz")).toBe("gzip");
    expect(compressionFromExportPath("database.sql.zst")).toBe("zstd");
    expect(compressionFromExportPath("database.sql")).toBe("none");
    expect(compressionFromExportPath("dump.bak")).toBe("none");
  });
});

describe("parseObservedVersion", () => {
  test.each([
    ["mariadb", "11.4.3-MariaDB-ubu2404"],
    // Official MariaDB 10.3 images report a Debian epoch and tilde in the package suffix.
    ["mariadb", "10.3.39-MariaDB-1:10.3.39+maria~ubu2004"],
    ["mysql", "8.0.36"],
    ["postgres", "16.4 (Debian 16.4-1.pgdg120+2)"],
  ] as const)("accepts %s version %s", (family, version) => {
    expect(parseObservedVersion(family, `${version}\n`)).toBe(version);
  });

  test.each([
    ["mysql", "10.3.39-MariaDB-1:10.3.39+maria~ubu2004"],
    ["mariadb", "8.0.36"],
    ["mariadb", "10.3.39-MariaDB\n10.4.1-MariaDB"],
    ["mariadb", "10.3.39-MariaDB; DROP"],
  ] as const)("rejects %s output %j", (family, stdout) => {
    expect(parseObservedVersion(family, stdout)).toBeUndefined();
  });
});
