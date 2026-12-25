import { describe, expect, test } from "bun:test";
import {
  defaultDatabaseName,
  isSystemDatabase,
  systemDatabaseNames,
  systemDatabaseRefusal,
} from "@lando/sdk/database-creds";

describe("system databases", () => {
  test.each([
    ["postgres", ["template0", "template1"]],
    ["mysql", ["mysql", "information_schema", "performance_schema", "sys"]],
    ["mariadb", ["mysql", "information_schema", "performance_schema", "sys"]],
    ["mongodb", ["admin", "config", "local"]],
    ["mssql", ["master", "model", "msdb", "tempdb"]],
  ] as const)("%s reserves %j", (family, names) => {
    expect(systemDatabaseNames(family)).toEqual(names);
    for (const name of names) expect(isSystemDatabase(family, name)).toBe(true);
    expect(isSystemDatabase(family, "shop")).toBe(false);
  });

  test("compares names case-insensitively in every family", () => {
    expect(isSystemDatabase("mssql", "MASTER")).toBe(true);
    expect(isSystemDatabase("mysql", "Information_Schema")).toBe(true);
    expect(isSystemDatabase("mongodb", "Admin")).toBe(true);
    expect(isSystemDatabase("postgres", "Template1")).toBe(true);
    expect(isSystemDatabase("postgres", "postgres")).toBe(false);
  });

  test("refuses an authored system database with name guidance", () => {
    const refusal = systemDatabaseRefusal({ family: "mssql", service: "db", database: "master" });

    expect(refusal).toMatchObject({
      _tag: "SqlCredentialTargetError",
      reason: "unsafe-name",
      service: "db",
      message: expect.stringContaining("`master` is a SQL Server system database"),
      remediation:
        "Set `creds.database` under `services.db` to a name that is not a SQL Server system database (master, model, msdb, tempdb).",
    });
  });

  test.each([
    ["postgres", "template1", "template1_db"],
    ["mysql", "sys", "sys_db"],
    ["mysql", "mysql", "mysql_db"],
    ["mariadb", "performance_schema", "performance_schema_db"],
    ["mongodb", "admin", "admin_db"],
    ["mssql", "Master", "Master_db"],
    ["mongodb", "Local", "Local_db"],
    ["postgres", "shop", "shop"],
    ["mssql", "MYSQL", "MYSQL"],
  ] as const)("%s defaults an app named %s to the database %s", (family, dataName, database) => {
    expect(defaultDatabaseName(family, dataName)).toBe(database);
    expect(isSystemDatabase(family, database)).toBe(false);
  });

  test("leaves an ordinary database name alone", () => {
    expect(systemDatabaseRefusal({ family: "mongodb", service: "db", database: "shop" })).toBeUndefined();
  });
});
