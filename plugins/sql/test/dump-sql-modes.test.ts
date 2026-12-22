import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { SqlDumpIncompatibleError } from "@lando/sdk/errors";
import { load } from "./support/load-dump.ts";
import { MARIADB_10_11, MARIADB_10_3, MARIADB_11_4, MYSQL_8_4 } from "./support/mysql-servers.ts";

const MYSQL_5_7 = MYSQL_8_4.replace("8.4.13", "5.7.44");
const MARIADB_10_2 = MARIADB_10_3.replace("10.3.39", "10.2.44");
const failureOf = (dump: string, answer: string): unknown => {
  try {
    load(dump, answer);
    return undefined;
  } catch (error) {
    return error;
  }
};
const removed = (mode: string, count = 1) => ({ kind: "sql-mode" as const, mode, count });

describe("SQL modes the database lacks", () => {
  test.each([
    ["NO_AUTO_CREATE_USER", MYSQL_8_4, MYSQL_5_7],
    ["NO_FIELD_OPTIONS", MYSQL_8_4, MARIADB_10_11],
    ["NO_KEY_OPTIONS", MYSQL_8_4, MARIADB_10_11],
    ["NO_TABLE_OPTIONS", MYSQL_8_4, MYSQL_5_7],
    ["IGNORE_BAD_TABLE_OPTIONS", MYSQL_5_7, MARIADB_10_3],
    ["TIME_ROUND_FRACTIONAL", MYSQL_5_7, MARIADB_10_11],
    ["TIME_TRUNCATE_FRACTIONAL", MARIADB_10_3, MYSQL_8_4],
  ])("%s goes only where the server lacks it", (mode, without, having) => {
    const dump = `SET sql_mode='ANSI_QUOTES,${mode},STRICT_TRANS_TABLES';\n`;
    expect(load(dump, without)).toMatchObject({
      text: "SET sql_mode='ANSI_QUOTES,STRICT_TRANS_TABLES';\n",
      adjustments: [removed(mode)],
    });
    expect(load(dump, having)).toMatchObject({ text: dump, adjustments: [] });
  });

  test.each([
    // What MariaDB and MySQL 5.7 store for a combination spells out the modes it turns on.
    [
      "ORACLE",
      "PIPES_AS_CONCAT,ANSI_QUOTES,IGNORE_SPACE,ORACLE,NO_KEY_OPTIONS,NO_TABLE_OPTIONS,NO_FIELD_OPTIONS,NO_AUTO_CREATE_USER,SIMULTANEOUS_ASSIGNMENT",
      MYSQL_8_4,
    ],
    ["MSSQL", "PIPES_AS_CONCAT,ANSI_QUOTES,IGNORE_SPACE,MSSQL,NO_KEY_OPTIONS", MYSQL_8_4],
    ["MAXDB", "MAXDB,NO_AUTO_CREATE_USER", MYSQL_8_4],
    ["DB2", "db2", MYSQL_8_4],
    ["POSTGRESQL", "POSTGRESQL", MYSQL_8_4],
    ["MYSQL323", "MYSQL323,HIGH_NOT_PRECEDENCE", MYSQL_8_4],
    ["MYSQL40", "MYSQL40", MYSQL_8_4],
    ["EMPTY_STRING_IS_NULL", "STRICT_ALL_TABLES,EMPTY_STRING_IS_NULL", MYSQL_8_4],
    ["SIMULTANEOUS_ASSIGNMENT", "SIMULTANEOUS_ASSIGNMENT", MARIADB_10_2],
    // This release always cuts the digits off that the mode says to round.
    ["TIME_ROUND_FRACTIONAL", "TIME_ROUND_FRACTIONAL", MARIADB_10_3],
  ])("%s refuses the dump, by that name", (name, value, answer) => {
    const error = failureOf(`SET NAMES utf8mb4;\nSET sql_mode='${value}';\n`, answer);
    expect(error).toBeInstanceOf(SqlDumpIncompatibleError);
    expect(error).toMatchObject({ service: "db", feature: "sql-mode", missing: name, reason: "unsupported" });
    expect(error).toHaveProperty("remediation", expect.stringContaining("mariadb:11.4"));
    expect(failureOf(`SET sql_mode='${value}';\n`, MARIADB_11_4)).toBeUndefined();
  });

  test("a mode that only a newer release of the product has points to that release", () => {
    // MySQL 5.7 always rounds the digits that this mode says to cut off.
    const error = failureOf("SET sql_mode='TIME_TRUNCATE_FRACTIONAL';\n", MYSQL_5_7);
    expect(error).toMatchObject({ missing: "TIME_TRUNCATE_FRACTIONAL", reason: "unsupported" });
    expect(error).toHaveProperty("remediation", expect.stringContaining(" type mysql:8.4"));
  });

  test.each([
    ["a list left empty", "SET sql_mode='NO_AUTO_CREATE_USER';", "SET sql_mode='';"],
    [
      "any case, empty names, and a repeated name",
      "SET SQL_MODE = 'no_auto_create_user,,ansi,No_Auto_Create_User';",
      "SET SQL_MODE = ',ansi';",
    ],
    ["a bare word", "SET sql_mode=NO_AUTO_CREATE_USER ;", "SET sql_mode='' ;"],
    ["double quotes", 'SET sql_mode="ANSI,NO_AUTO_CREATE_USER";', 'SET sql_mode="ANSI";'],
    [
      "every way to name the session's mode",
      "SET SESSION sql_mode='NO_AUTO_CREATE_USER';SET @@session.sql_mode := 'NO_AUTO_CREATE_USER';/*!40101 SET @OLD=@@SQL_MODE, @@LOCAL.SQL_MODE='NO_AUTO_CREATE_USER' */;",
      "SET SESSION sql_mode='';SET @@session.sql_mode := '';/*!40101 SET @OLD=@@SQL_MODE, @@LOCAL.SQL_MODE='' */;",
    ],
    [
      "a collation in the same statement",
      "SET collation_connection=utf8mb4_nopad_bin, sql_mode='NO_AUTO_CREATE_USER,ANSI', @@collation_connection='utf8mb4_nopad_bin';",
      "SET collation_connection=utf8mb4_0900_bin, sql_mode='ANSI', @@collation_connection='utf8mb4_0900_bin';",
    ],
  ])("changes %s", (_label, dump, expected) => {
    for (const chunks of ["one", "bytes"] as const) expect(load(dump, MYSQL_8_4, chunks).text).toBe(expected);
  });

  test.each([
    ["a mode Lando does not know", "SET sql_mode='ANSI,FUTURE_MODE';"],
    [
      "a mode every server has",
      "SET sql_mode='ONLY_FULL_GROUP_BY,ANSI,TRADITIONAL,PAD_CHAR_TO_FULL_LENGTH';",
    ],
    ["a variable", "SET @m='ORACLE,NO_AUTO_CREATE_USER';SET sql_mode=@m;"],
    ["an expression", "SET sql_mode=CONCAT('ORACLE','');"],
    ["a number", "SET sql_mode=268435456;"],
    ["a list with a space, which servers reject", "SET sql_mode='ANSI, NO_AUTO_CREATE_USER';"],
    ["a name in double quotes under ANSI_QUOTES", "SET sql_mode='ANSI_QUOTES';SET sql_mode=\"ORACLE\";"],
    ["the server's own mode", "SET GLOBAL sql_mode='NO_AUTO_CREATE_USER';"],
    ["another setting", "SET @x='NO_AUTO_CREATE_USER', optimizer_switch='NO_AUTO_CREATE_USER';"],
    ["a comment for another server", "SET /*M!100100 sql_mode='NO_AUTO_CREATE_USER', */ @x=1;"],
    [
      "text in a row or a body",
      "INSERT INTO t VALUES ('SET sql_mode=''ORACLE'';');CREATE PROCEDURE p() SET sql_mode='ORACLE';",
    ],
  ])("leaves %s to the server", (_label, dump) => {
    for (const chunks of ["one", "bytes"] as const)
      expect(load(dump, MYSQL_8_4, chunks)).toMatchObject({ text: dump, adjustments: [] });
  });

  test("quotes read as the shortened list says", () => {
    const row = "INSERT INTO \"t;\" VALUES ('\\');\n";
    const collation = (name: string) => `CREATE TABLE u (a int) COLLATE=${name};\n`;
    const dump = (modes: string, name: string) =>
      `SET sql_mode='${modes}';SET @m=@@sql_mode, sql_mode='';SET sql_mode=@m;\n${row}${collation(name)}`;
    expect(
      load(dump("ANSI_QUOTES,NO_AUTO_CREATE_USER,NO_BACKSLASH_ESCAPES", "utf8mb4_nopad_bin"), MYSQL_8_4),
    ).toMatchObject({
      text: dump("ANSI_QUOTES,NO_BACKSLASH_ESCAPES", "utf8mb4_0900_bin"),
      stopped: undefined,
    });
  });

  test("lists modes last, by name, with a count for each", () => {
    const dump =
      "SET sql_mode='NO_TABLE_OPTIONS,NO_AUTO_CREATE_USER';SET sql_mode='NO_AUTO_CREATE_USER';CREATE TABLE t (a int) COLLATE utf8mb4_nopad_bin;";
    expect(load(dump, MYSQL_8_4).adjustments).toMatchObject([
      { kind: "collation" },
      removed("NO_AUTO_CREATE_USER", 2),
      removed("NO_TABLE_OPTIONS"),
    ]);
  });

  test("without a server description every mode stays", () => {
    const dump = "SET sql_mode='ORACLE,NO_AUTO_CREATE_USER';";
    expect(load(dump, undefined, "one", "mysql")).toMatchObject({ text: dump, adjustments: [] });
  });

  test("a real dump with routines from MariaDB loses only the mode MySQL lacks", async () => {
    const dump = await readFile(
      new URL("./fixtures/dumps/mariadb-dump-11.4-objects.sql", import.meta.url),
      "utf8",
    );
    const result = load(dump, MYSQL_8_4);
    expect(result.text).toBe(
      load(dump, undefined, "one", "mysql")
        .text.replaceAll(",NO_AUTO_CREATE_USER,", ",")
        .replace("COLLATE=utf8mb4_uca1400_ai_ci", "COLLATE=utf8mb4_0900_ai_ci"),
    );
    expect(result.adjustments.at(-1)).toEqual(removed("NO_AUTO_CREATE_USER", 4));
    expect(result.stopped).toBeUndefined();
  });
});
