import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { SqlDumpIncompatibleError } from "@lando/sdk/errors";
import { parseMysqlServer } from "../src/mysql-collations.ts";
import { load } from "./support/load-dump.ts";
import {
  COLLATION_ALIASES,
  MARIADB_10_11,
  MARIADB_10_3,
  MARIADB_11_4,
  MYSQL_8_4,
} from "./support/mysql-servers.ts";

const failureOf = (dump: string, answer: string): unknown => {
  try {
    load(dump, answer);
    return undefined;
  } catch (error) {
    return error;
  }
};
const collation = (from: string, to: string, basis: "alias" | "approximation", count = 1) => ({
  kind: "collation" as const,
  from,
  to,
  basis,
  count,
});
const table = (name: string) => `CREATE TABLE t (a int) DEFAULT CHARSET=utf8mb4 COLLATE=${name};\n`;

describe("collation replacements", () => {
  test.each([
    ["utf8mb4_0900_ai_ci", MARIADB_10_3, "utf8mb4_unicode_520_nopad_ci", "approximation"],
    ["utf8mb4_0900_bin", MARIADB_10_3, "utf8mb4_nopad_bin", "alias"],
    ["utf8mb4_uca1400_ai_ci", MYSQL_8_4, "utf8mb4_0900_ai_ci", "approximation"],
    ["utf8mb4_uca1400_as_ci", MYSQL_8_4, "utf8mb4_0900_as_ci", "approximation"],
    ["utf8mb4_uca1400_as_cs", MYSQL_8_4, "utf8mb4_0900_as_cs", "approximation"],
    ["utf8mb4_uca1400_turkish_ai_ci", MYSQL_8_4, "utf8mb4_tr_0900_ai_ci", "approximation"],
    ["utf8mb4_uca1400_spanish2_as_cs", MYSQL_8_4, "utf8mb4_es_trad_0900_as_cs", "approximation"],
    ["utf8mb4_uca1400_ai_ci", MARIADB_10_3, "utf8mb4_unicode_520_ci", "approximation"],
  ] as const)("%s", (from, answer, to, basis) => {
    const result = load(table(from), answer);
    expect(result.text).toBe(table(to));
    expect(result.adjustments).toEqual([collation(from, to, basis)]);
  });

  test.each(COLLATION_ALIASES)("%s and %s stand in for each other", (mysql, mariadb) => {
    const toMariadb = load(table(mysql), MARIADB_10_11);
    expect(toMariadb.text).toBe(table(mariadb));
    expect(toMariadb.adjustments).toEqual([collation(mysql, mariadb, "alias")]);
    const toMysql = load(table(mariadb), MYSQL_8_4);
    expect(toMysql.text).toBe(table(mysql));
    expect(toMysql.adjustments).toEqual([collation(mariadb, mysql, "alias")]);
    expect(load(table(mysql), MARIADB_11_4).text).toBe(table(mysql));
  });

  test.each([
    ["MariaDB 11.4 has the MySQL name itself", "utf8mb4_0900_ai_ci", MARIADB_11_4],
    ["a full UCA 14.0.0 name", "utf8mb4_uca1400_ai_ci", MARIADB_10_11],
    ["a name without its character set", "uca1400_ai_ci", MARIADB_10_11],
    ["utf8mb3 on a server that lists utf8", "utf8mb3_general_ci", MARIADB_10_3],
    ["utf8 on a server that lists utf8mb3", "utf8_general_ci", MYSQL_8_4],
    ["the default", "DEFAULT", MYSQL_8_4],
  ])("keeps %s", (_label, name, answer) => {
    expect(load(table(name), answer)).toMatchObject({ text: table(name), adjustments: [] });
  });

  test.each([
    ["utf8mb4_ja_0900_as_cs", MARIADB_10_11, "services.db.type mysql:8.4"],
    ["utf8mb4_zh_0900_as_cs", MARIADB_11_4, "services.db.type mysql:8.4"],
    ["utf8mb4_nb_0900_ai_ci", MARIADB_10_3, "services.db.type mysql:8.4"],
    // Only a MariaDB from the service's own image is this old, and a new type would not replace it.
    ["utf8mb4_0900_as_cs", MARIADB_10_3, " type mariadb:11.4"],
    ["utf8mb4_tr_0900_ai_ci", MARIADB_10_3, " type mariadb:11.4"],
    ["utf8mb4_uca1400_turkish_nopad_ai_ci", MARIADB_10_3, " type mariadb:11.4"],
    ["utf8mb4_uca1400_persian_ai_ci", MYSQL_8_4, "services.db.type mariadb:11.4"],
    ["utf8mb4_uca1400_sinhala_as_cs", MYSQL_8_4, "services.db.type mariadb:11.4"],
    ["utf8mb4_unicode_nopad_ci", MYSQL_8_4, "services.db.type mariadb:11.4"],
  ])("refuses %s, which has no close match there, and points to %s%s", (name, answer, change) => {
    const error = failureOf(table(name), answer);
    expect(error).toBeInstanceOf(SqlDumpIncompatibleError);
    expect(error).toMatchObject({
      service: "db",
      feature: "collation",
      missing: name,
      reason: "unsupported",
    });
    expect(error).toHaveProperty("remediation", expect.stringContaining(change));
  });

  test.each(["utf8mb4_future_ci", "utf8mb4_xx_0900_ai_ci", "utf8mb4_uca1400_klingon_ai_ci"])(
    "%s, which no known database has, points to no service type",
    (name) => {
      for (const answer of [MYSQL_8_4, MARIADB_10_11]) {
        const error = failureOf(table(name), answer);
        expect(error).toMatchObject({ missing: name });
        expect(error).toHaveProperty("remediation", expect.not.stringMatching(/mysql:|mariadb:/u));
      }
    },
  );

  test("MySQL older than 8.0 is not told to change its type", () => {
    const old = MYSQL_8_4.replace("8.4.13", "5.7.44").replaceAll(/^collation\tutf8mb4\S*_0900_.*\n/gmu, "");
    const error = failureOf(table("utf8mb4_0900_ai_ci"), old);
    expect(error).toHaveProperty("remediation", expect.stringContaining(" type mysql:8.4"));
    expect(error).toHaveProperty("remediation", expect.not.stringContaining("app:config:set"));
  });

  test("keeps a character set the server does not have", () => {
    const dump =
      "CREATE TABLE t (a int) CHARSET=utf8mb9 COLLATE=utf8mb9_general_ci;CREATE TABLE u (a int) COLLATE=utf8mb9_bin;";
    expect(load(dump, MYSQL_8_4)).toMatchObject({ text: dump, adjustments: [] });
  });

  test("a name without its character set takes the one written beside it", () => {
    const column = (options: string) => `CREATE TABLE t (a text ${options});`;
    const result = load(column("CHARACTER SET utf8mb4 COLLATE uca1400_nopad_as_ci"), MYSQL_8_4);
    expect(result.text).toBe(column("CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci"));
    expect(result.adjustments).toEqual([collation("uca1400_nopad_as_ci", "utf8mb4_0900_as_ci", "alias")]);
    expect(failureOf(column("CHARSET utf8mb4 COLLATE uca1400_persian_as_ci"), MYSQL_8_4)).toMatchObject({
      missing: "uca1400_persian_as_ci",
      remediation: expect.stringContaining("mariadb:11.4"),
    });
    // Nothing says which character set this one is for.
    const bare = column("COLLATE uca1400_as_ci");
    expect(load(bare, MYSQL_8_4).text).toBe(bare);
  });

  test("a name longer than any identifier is left to the server", () => {
    const long = table(`utf8mb4_${"x".repeat(700)}`);
    expect(load(long, MYSQL_8_4).text).toBe(long);
    expect(failureOf(table(`utf8mb4_${"x".repeat(56)}`), MYSQL_8_4)).toBeInstanceOf(SqlDumpIncompatibleError);
  });

  test("without a server description only the other rules run", () => {
    const dump = `SET @@SESSION.SQL_LOG_BIN=0;\n${table("utf8mb4_0900_ai_ci")}${table("utf8mb4_ja_0900_as_cs")}`;
    const result = load(dump, undefined);
    expect(result.text).toBe(dump.slice(dump.indexOf(";")));
    expect(result.adjustments).toEqual([{ kind: "replication", count: 1 }]);
  });
});

// Each statement writes OLD where a replacement belongs and KEEP where the same name must stay.
const fill = (statement: string, old: string) =>
  statement.replaceAll("OLD", old).replaceAll("KEEP", "utf8mb4_0900_ai_ci");
const FROM = "utf8mb4_0900_ai_ci";
const TO = "utf8mb4_uca1400_nopad_ai_ci";

test.each([
  [
    "database options",
    "CREATE DATABASE /*!32312 IF NOT EXISTS*/ `app` /*!40100 DEFAULT CHARACTER SET utf8mb4 COLLATE OLD */ /*!80016 DEFAULT ENCRYPTION='N' */;",
  ],
  [
    "an altered database",
    "ALTER DATABASE `app` CHARACTER SET utf8mb4 COLLATE OLD ;ALTER SCHEMA COLLATE = OLD;",
  ],
  [
    "table and column options",
    "CREATE TABLE `app`.`t` (\n  `a` varchar(9) CHARACTER SET utf8mb4 COLLATE OLD NOT NULL DEFAULT 'COLLATE KEEP',\n  `b` enum('x','COLLATE KEEP') COLLATE 'OLD' DEFAULT NULL COMMENT 'COLLATE KEEP',\n  `n` decimal(3,2) DEFAULT -1.50, `d` datetime(6) DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),\n  `c` text COLLATE OLD,\n  PRIMARY KEY (`a`), KEY `COLLATE KEEP` (`b`(3))\n) ENGINE=InnoDB AUTO_INCREMENT=3 DEFAULT CHARSET=utf8mb4 COLLATE=OLD COMMENT='COLLATE=KEEP'\n/*!50100 PARTITION BY KEY (a) PARTITIONS 2 */;",
  ],
  [
    "columns with a stock default",
    "CREATE TABLE d (a text DEFAULT _utf8mb4'x' COMMENT 'y' COLLATE OLD, b int DEFAULT -1 NOT NULL COLLATE OLD, c text DEFAULT (concat('x' COLLATE KEEP)) NOT NULL COLLATE OLD, d timestamp DEFAULT now() ON UPDATE now() COLLATE OLD, e char(1) DEFAULT NULL COMMENT '' COLLATE OLD);",
  ],
  [
    "altered tables",
    "ALTER TABLE t DEFAULT COLLATE OLD, CONVERT TO CHARACTER SET utf8mb4 COLLATE OLD, ADD COLUMN x text COLLATE OLD FIRST, ADD (y text COLLATE OLD, z int), MODIFY m varchar(3) COLLATE OLD, CHANGE COLUMN `o` `n` text COLLATE OLD;",
  ],
  [
    "session settings",
    "SET NAMES utf8mb4 COLLATE OLD;\n/*!50003 SET collation_connection  = OLD */ ;SET SESSION collation_connection='OLD', @x=1;SET @@session.collation_connection = \"OLD\", @@collation_connection=OLD;",
  ],
  [
    "expressions, queries, and generated columns",
    "CREATE TABLE g (a varchar(9) GENERATED ALWAYS AS (concat(b COLLATE KEEP)) VIRTUAL COLLATE KEEP, c text DEFAULT ('x' COLLATE KEEP), e varchar(3) DEFAULT 'x' COLLATE KEEP, f text DEFAULT CASE WHEN 1 THEN 'x' COLLATE KEEP ELSE 'y' END COLLATE KEEP, g text DEFAULT 'a' 'b' COLLATE KEEP, h text DEFAULT f(1) COLLATE KEEP, i int DEFAULT 1 + 1 COMMENT 'x' COLLATE KEEP, CHECK (a = 'x' COLLATE KEEP));" +
      "CREATE TABLE s COLLATE OLD AS SELECT 'x' COLLATE KEEP AS y;CREATE TABLE l (SELECT 'x' COLLATE KEEP y);" +
      "CREATE VIEW v AS SELECT 'x' COLLATE KEEP AS y;SELECT 'x' COLLATE KEEP;",
  ],
  ["variables and other scopes", "SET @c = 'KEEP';SET collation_connection = @c;"],
  [
    "a different character set beside the name",
    "CREATE TABLE t (a text CHARACTER SET latin1 COLLATE KEEP) COLLATE OLD;",
  ],
  [
    "rows, comments, and routine bodies",
    "-- COLLATE KEEP; CREATE TABLE c (a int) COLLATE=KEEP;\n# '\n/* ' CREATE TABLE c (a int) COLLATE=KEEP; */INSERT INTO t VALUES ('it''s\\';\nCREATE TABLE t (a int) COLLATE=KEEP;\n',\"\\\"\nSET NAMES utf8mb4 COLLATE KEEP;\n\",'\\\\'),(`;`,\\N);\n" +
      "DELIMITER ;;\nCREATE PROCEDURE p()\nBEGIN\n  CREATE TABLE t (a int) COLLATE=KEEP;\nSET collation_connection = KEEP;\nEND ;;\nDELIMITER ;\nCREATE TABLE t (a int) COLLATE=OLD;",
  ],
  [
    "routines, which name them in their parameters and return types",
    "DELIMITER //\nCREATE FUNCTION f(a varchar(9) CHARSET utf8mb4 COLLATE OLD, b enum('x)', ',') COLLATE OLD) RETURNS varchar(9) CHARSET utf8mb4 COLLATE OLD COMMENT 'COLLATE KEEP' RETURN 'a' COLLATE KEEP//\n" +
      "CREATE FUNCTION g(a text) RETURNS text COLLATE OLD BEGIN DECLARE x text COLLATE KEEP; RETURN x; END//\n" +
      "CREATE FUNCTION h() RETURNS int RETURN 'a' COLLATE KEEP = 'A'//\n" +
      "CREATE PROCEDURE `p (`(IN a char(3) COLLATE OLD, OUT b decimal(3,2), INOUT c text CHARACTER SET utf8mb4 COLLATE OLD) SELECT 'a' COLLATE KEEP//\n" +
      "CREATE OR REPLACE AGGREGATE FUNCTION s(a text COLLATE OLD) RETURNS text CHARACTER SET utf8mb4 COLLATE OLD BEGIN RETURN a; END//\nDELIMITER ;\n",
  ],
  ["a client command without a delimiter", "USE `app`\nCREATE TABLE t (a int) COLLATE=OLD"],
  [
    "quoted names that contain escapes",
    "CREATE TABLE `a``b\\` (`c;` text COLLATE OLD);INSERT INTO `x\\` VALUES (1);ALTER TABLE t COLLATE OLD;",
  ],
])("changes only the collation options of %s", (_label, statement) => {
  const input = fill(statement, FROM);
  const expected = fill(statement, TO);
  const count = statement.split("OLD").length - 1;
  for (const chunks of ["one", "bytes"] as const) {
    const result = load(input, MARIADB_10_11, chunks);
    expect(result.text).toBe(expected);
    expect(result.adjustments).toEqual(count === 0 ? [] : [collation(FROM, TO, "alias", count)]);
  }
});

test("reads version comments as the target server does", () => {
  const from = "utf8mb4_uca1400_ai_ci";
  const dump =
    "CREATE TABLE t (a int) /*M!100000 COLLATE=NAME */ /*!80000 COLLATE=NAME */ /*!90900 COLLATE=NAME */;";
  const mysql = load(dump.replaceAll("NAME", from), MYSQL_8_4);
  expect(mysql.text).toBe(
    dump.replace("80000 COLLATE=NAME", "80000 COLLATE=utf8mb4_0900_ai_ci").replaceAll("NAME", from),
  );
  // MariaDB 10.11 runs only its own comment and leaves MySQL 8.0's alone.
  const mariadb = load(dump.replaceAll("NAME", FROM), MARIADB_10_11);
  expect(mariadb.text).toBe(
    dump.replace("100000 COLLATE=NAME", `100000 COLLATE=${TO}`).replaceAll("NAME", FROM),
  );
});

test("goes on after the bulk-load check Percona Server's mysqldump writes", () => {
  const from = "utf8mb4_uca1400_ai_ci";
  const before = [
    "SELECT COUNT(*) INTO @rocksdb_has_p_s_session_variables FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME = 'session_variables'",
    "SET @rocksdb_get_is_supported = IF (@rocksdb_has_p_s_session_variables, 'SELECT COUNT(*) INTO @rocksdb_is_supported FROM performance_schema.session_variables WHERE VARIABLE_NAME=\\'rocksdb_bulk_load\\'', 'SELECT 0')",
    "PREPARE s FROM @rocksdb_get_is_supported",
    "EXECUTE s",
    "DEALLOCATE PREPARE s",
    "SET @rocksdb_enable_bulk_load = IF (@rocksdb_is_supported, 'SET SESSION rocksdb_bulk_load = 1', 'SET @rocksdb_dummy_bulk_load = 0')",
    "PREPARE s FROM @rocksdb_enable_bulk_load",
    "EXECUTE s",
  ]
    .map((statement) => `/*!50717 ${statement} */;\n`)
    .join("");
  const result = load(before + table(from), MYSQL_8_4);
  expect(result.text).toBe(before + table("utf8mb4_0900_ai_ci"));
});

test("lists collations after the other adjustments, by name", () => {
  const dump = `SET @@SESSION.SQL_LOG_BIN=0;\n${table("utf8mb4_0900_bin")}${table("utf8mb4_0900_ai_ci")}${table("UTF8MB4_0900_BIN")}`;
  expect(load(dump, MARIADB_10_11).adjustments).toEqual([
    { kind: "replication", count: 1 },
    collation("utf8mb4_0900_ai_ci", TO, "alias"),
    collation("utf8mb4_0900_bin", "utf8mb4_nopad_bin", "alias", 2),
  ]);
});

describe("following the session's quote rules", () => {
  const after = table(FROM);
  const changed = table(TO);

  test.each([
    ["NO_BACKSLASH_ESCAPES", "SET sql_mode='NO_BACKSLASH_ESCAPES';INSERT INTO t VALUES ('\\');\n"],
    ["ANSI_QUOTES", "SET SESSION sql_mode=ANSI_QUOTES;INSERT INTO \"t;\" VALUES ('\\'');\n"],
    [
      "a mode saved and restored",
      "SET @OLD=@@SQL_MODE, SQL_MODE='NO_BACKSLASH_ESCAPES';INSERT INTO t VALUES ('\\');SET SQL_MODE=@OLD;INSERT INTO t VALUES ('\\'');\n",
    ],
    [
      "a client character set saved and restored",
      "SET @saved = @@character_set_client;SET character_set_client = latin1;SET character_set_client = @saved;\n",
    ],
    [
      "a mode behind a version comment meant for another server",
      "/*!80000 SESSION */ SET sql_mode='NO_BACKSLASH_ESCAPES';INSERT INTO t VALUES ('\\');\n",
    ],
    [
      "a mode only another server sets",
      "/*!80000 SET sql_mode='NO_BACKSLASH_ESCAPES' */;INSERT INTO t VALUES ('\\'');\n",
    ],
    [
      "a mode read before it changes",
      "SET @m=@@session.sql_mode, sql_mode='NO_BACKSLASH_ESCAPES';SET sql_mode=@m;INSERT INTO t VALUES ('\\'');\n",
    ],
    [
      "an unrelated variable",
      "SET @old=@@sql_mode;SELECT @old;SELECT @other := 1;INSERT INTO t VALUES ('\\'');\n",
    ],
    [
      "a prepared statement that changes nothing here",
      "/*!50600 SET @bulk = IF (@supported, 'SET SESSION rocksdb_bulk_load = 1', 'SET @dummy = 0') */;PREPARE s FROM @bulk;EXECUTE s;DEALLOCATE PREPARE s;\n",
    ],
    ["statements in a transaction", "BEGIN;BEGIN WORK;START TRANSACTION;;COMMIT;\n"],
  ])("goes on after %s", (_label, before) => {
    expect(load(before + after, MARIADB_10_11).text).toBe(before + changed);
  });

  test.each([
    ["a mode the dump does not show", "SET sql_mode=@unknown;INSERT INTO t VALUES ('\\'');\n"],
    ["an ANSI_QUOTES name with a backslash", "SET sql_mode='ANSI_QUOTES';INSERT INTO \"t\\\" VALUES (1);\n"],
    ["a client character set with other letters for ASCII bytes", "SET NAMES swe7;\n"],
    [
      "a variable a query may set",
      "SET @m=@@sql_mode;SELECT @m := 'NO_BACKSLASH_ESCAPES';SET sql_mode=@m;INSERT INTO t VALUES ('\\'');\n",
    ],
    [
      "a variable a trigger may set",
      "CREATE TRIGGER r BEFORE INSERT ON t FOR EACH ROW SET @m = 'NO_BACKSLASH_ESCAPES';\nSET @m=@@sql_mode;INSERT INTO t VALUES (1);SET sql_mode=@m;INSERT INTO t VALUES ('\\'');\n",
    ],
    [
      "a variable set in the same statement",
      "SET @m='';SET @m='NO_BACKSLASH_ESCAPES', sql_mode=@m;INSERT INTO t VALUES ('\\'');\n",
    ],
    [
      "a mode that may be global",
      "SET GLOBAL time_zone='x', sql_mode='NO_BACKSLASH_ESCAPES';INSERT INTO t VALUES ('\\'');\n",
    ],
    ["a server-wide mode", "SET GLOBAL sql_mode=@unknown;\n"],
    ["a program", "BEGIN NOT ATOMIC SET sql_mode='NO_BACKSLASH_ESCAPES'; END;\n"],
    ["a call", "CALL p();\n"],
    ["a prepared statement the dump does not show", "PREPARE s FROM @x;EXECUTE s;\n"],
    ["a prepared statement that sets the mode", "PREPARE s FROM 'SET sql_mode=ansi';EXECUTE s;\n"],
    ["a client command on its own line", "source other.sql\n"],
    ["a client character set the dump does not show", "SET character_set_client = @unknown;\n"],
    ["a client command inside a statement", "SELECT 1 \\G\n"],
    ["an unreadable delimiter", "DELIMITER '\n"],
  ])("changes nothing after %s", (_label, before) => {
    const dump = `${before}${after}SET @@SESSION.SQL_LOG_BIN=0;\n`;
    for (const chunks of ["one", "bytes"] as const)
      expect(load(dump, MARIADB_10_11, chunks)).toMatchObject({ text: dump, adjustments: [] });
  });
});

describe("client character sets", () => {
  const after = table(FROM);
  const changed = table(TO);
  const bytes = (...parts: ReadonlyArray<string | ReadonlyArray<number>>) =>
    Buffer.concat(
      parts.map((part) => (typeof part === "string" ? Buffer.from(part) : Buffer.from([...part]))),
    );

  test.each(["utf8mb3", "latin1", "cp1251", "euckr", "binary"])("goes on in %s", (charset) => {
    const row = bytes(
      `SET NAMES ${charset};INSERT INTO t VALUES ('`,
      [0xa4, 0xa2, 0xb0, 0xa1],
      "\\'','x');\n",
    );
    const result = load(bytes([...row], after), MARIADB_10_11);
    expect(result.bytes).toEqual(bytes([...row], changed));
  });

  test.each(["gbk", "gb18030", "big5", "sjis", "cp932"])(
    "changes nothing after %s, where a quote can be half of a character",
    (charset) => {
      const dump = bytes(`SET NAMES ${charset};INSERT INTO t VALUES ('`, [0x95, 0x5c], "');", after);
      expect(load(dump, MARIADB_10_11)).toMatchObject({
        bytes: dump,
        adjustments: [],
        stopped: { reason: "unknown-charset", byte: 1 },
      });
    },
  );

  test("the sandbox line goes even when the dump cannot be read", () => {
    const answer = MARIADB_10_11.replace("\tutf8mb3\n", "\tswe7\n");
    const line = "/*M!999999\\- enable the sandbox mode */ \n";
    for (const chunks of ["one", "bytes"] as const)
      expect(load(line + after, answer, chunks)).toMatchObject({
        text: after,
        adjustments: [{ kind: "sandbox-line", count: 1 }],
      });
  });
});

describe("dollar quotes", () => {
  const from = "utf8mb4_uca1400_ai_ci";
  const inner = `CREATE TABLE t (a int) COLLATE=${from};`;

  test.each(["$$", "$tag$", "$a1_$"])("a row in %s keeps its value on MySQL 8.4", (tag) => {
    const dump = `INSERT INTO t VALUES (${tag}it's; ${inner}${tag});\n${inner}`;
    for (const chunks of ["one", "bytes"] as const)
      expect(load(dump, MYSQL_8_4, chunks)).toMatchObject({ text: dump, adjustments: [] });
  });

  test.each([
    ["a name with dollars", "INSERT INTO a$b$c VALUES (1);", MYSQL_8_4, "utf8mb4_0900_ai_ci"],
    ["one dollar", "SELECT $a, 1;", MYSQL_8_4, "utf8mb4_0900_ai_ci"],
    [
      "a delimiter of dollars",
      "DELIMITER $$\nCREATE PROCEDURE p() BEGIN SELECT 1; END $$\nDELIMITER ;\n",
      MYSQL_8_4,
      "utf8mb4_0900_ai_ci",
    ],
    ["a release that has none", "SELECT $$;", MYSQL_8_4.replace("8.4.13", "8.0.40"), "utf8mb4_0900_ai_ci"],
    ["MariaDB, which has none", "SELECT $$;", MARIADB_10_3, "utf8mb4_unicode_520_ci"],
  ])("goes on after %s", (_label, before, answer, to) => {
    for (const chunks of ["one", "bytes"] as const)
      expect(load(before + inner, answer, chunks).text).toBe(before + inner.replace(from, to));
  });
});

describe("the same dump in other chunks", () => {
  test("a statement at the length limit is held, one byte more is not", () => {
    const limit = 4 * 1024 * 1024;
    const statement = (length: number) => {
      const [start, end] = ["CREATE TABLE t (a int COMMENT '", `') COLLATE ${FROM}`];
      return `${start}${"x".repeat(length - start.length - end.length)}${end};\n`;
    };
    for (const chunks of ["one", 4093, 65_536] as const) {
      const held = statement(limit);
      expect(load(held, MARIADB_10_11, chunks).text === held.replace(FROM, TO)).toBe(true);
      const long = statement(limit + 1);
      const result = load(long + table(FROM), MARIADB_10_11, chunks);
      expect(result.text === long + table(TO)).toBe(true);
      expect(result.adjustments).toEqual([collation(FROM, TO, "alias")]);
    }
  });
});

test("a multiline row that looks like a dump statement keeps every line", () => {
  const dump =
    "INSERT INTO t VALUES ('\nCREATE DEFINER=`a`@`b` PROCEDURE p()\nSET @@SESSION.SQL_LOG_BIN=0;\nSET @@GLOBAL.GTID_PURGED='',1);\n";
  expect(load(dump, MARIADB_10_11)).toMatchObject({ text: dump, adjustments: [] });
});

test("bytes that are not UTF-8 pass through a changed statement", () => {
  const before = Buffer.concat([
    Buffer.from("CREATE TABLE `"),
    Buffer.of(0xc0, 0xa0, 0xff),
    Buffer.from("` (a int) COLLATE "),
  ]);
  const result = load(Buffer.concat([before, Buffer.from(`${FROM};`)]), MARIADB_10_11, "bytes");
  expect(result.bytes).toEqual(Buffer.concat([before, Buffer.from(`${TO};`)]));
});

test("a statement too long to hold passes through whole and the next one is still read", () => {
  const body = "x".repeat(5 * 1024 * 1024);
  const long = `CREATE DEFINER=a@b VIEW v AS SELECT '${body}';\n`;
  for (const chunks of ["one", 65_536] as const)
    expect(load(long + table(FROM), MARIADB_10_11, chunks).text === long + table(TO)).toBe(true);
});

test.each([
  ["mysqldump-8.4-objects.sql", MARIADB_10_11, FROM, TO],
  ["mariadb-dump-11.4-objects.sql", MYSQL_8_4, "utf8mb4_uca1400_ai_ci", "utf8mb4_0900_ai_ci"],
])("a real dump changes only its table collation (%s)", async (name, answer, from, to) => {
  const dump = await readFile(new URL(`./fixtures/dumps/${name}`, import.meta.url), "utf8");
  const plain = load(dump, undefined, "one", answer === MYSQL_8_4 ? "mysql" : "mariadb");
  for (const chunks of ["one", "bytes"] as const) {
    const result = load(dump, answer, chunks);
    expect(result.text).toBe(plain.text.replace(`COLLATE=${from}`, `COLLATE=${to}`));
    expect(result.adjustments.at(-1)).toMatchObject({ kind: "collation", from, to, count: 1 });
    expect(result.stopped).toBeUndefined();
  }
});

test("a real dump full of text that looks like SQL changes only its own collations", async () => {
  const dump = await readFile(
    new URL("./fixtures/dumps/mysqldump-8.4-lookalikes.sql", import.meta.url),
    "utf8",
  );
  const options = [
    `) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=${FROM} COMMENT=`,
    `SET collation_connection  = ${FROM} */ ;`,
    `SET collation_connection      = ${FROM} */;`,
  ];
  const expected = options.reduce(
    (text, option) => text.replace(option, option.replace(FROM, TO)),
    load(dump, undefined, "one", "mariadb").text,
  );
  for (const chunks of ["one", "bytes"] as const) {
    const result = load(dump, MARIADB_10_11, chunks);
    expect(result.text).toBe(expected);
    expect(result.adjustments).toEqual([
      { kind: "definer", count: 2 },
      { kind: "replication", count: 3 },
      collation(FROM, TO, "alias", 3),
    ]);
    expect(result.stopped).toBeUndefined();
  }
});

/** Dumps of functions, procedures, triggers, events, and views that loaded with the same results across products. */
const programs = (name: string) =>
  readFile(new URL(`./fixtures/dumps/${name}-programs.sql`, import.meta.url), "latin1");
/** Applies `edit` to every line but rows, which hold text that looks like the rest. */
const outsideRows = (dump: string, edit: (line: string) => string) =>
  dump
    .split("\n")
    .map((line) => (/^(?:INSERT INTO|\(\d)/u.test(line) ? line : edit(line)))
    .join("\n");
const withoutDefiner = (line: string) => line.replace(/\/\*!50\d17 DEFINER=\S+?\*\/ |DEFINER=\S+ /u, "");

test("a real MySQL dump of stored programs keeps all but what MariaDB lacks", async () => {
  const dump = await programs("mysqldump-8.4");
  const expected = outsideRows(dump, (line) =>
    withoutDefiner(line)
      .replaceAll("utf8mb4_0900_ai_ci", "utf8mb4_uca1400_nopad_ai_ci")
      .replaceAll("utf8mb4_0900_as_cs", "utf8mb4_uca1400_nopad_as_cs"),
  );
  for (const chunks of ["one", "bytes"] as const) {
    const { bytes, stopped } = load(Buffer.from(dump, "latin1"), MARIADB_10_11, chunks);
    expect(bytes.toString("latin1")).toBe(expected);
    expect(stopped).toBeUndefined();
  }
});

test("a real MariaDB dump of stored programs keeps all but what MySQL lacks", async () => {
  const dump = await programs("mariadb-dump-11.8");
  const expected = outsideRows(dump.slice(dump.indexOf("\n") + 1), (line) =>
    withoutDefiner(line).replaceAll("utf8mb4_uca1400_a", "utf8mb4_0900_a"),
  );
  for (const chunks of ["one", "bytes"] as const) {
    const { bytes, stopped } = load(Buffer.from(dump, "latin1"), MYSQL_8_4, chunks);
    expect(bytes.toString("latin1")).toBe(expected);
    expect(stopped).toBeUndefined();
  }
});

test("MariaDB's own loops, aggregates, and Oracle packages lose only their definers", async () => {
  const dump = await programs("mariadb-dump-11.8-oracle");
  const { text, adjustments, stopped } = load(dump, MARIADB_10_11);
  expect(text).toBe(outsideRows(dump.slice(dump.indexOf("\n") + 1), withoutDefiner));
  expect(adjustments).toMatchObject([{ kind: "sandbox-line" }, { kind: "definer", count: 5 }]);
  expect(stopped).toBeUndefined();
});

describe("reading a server's description", () => {
  test("takes the dialect, version, session, and full collation names", () => {
    const mariadb = parseMysqlServer(MARIADB_10_11);
    expect(mariadb).toMatchObject({ dialect: "mariadb", version: 101_120, clientCharset: "utf8mb3" });
    expect(mariadb?.collations.get("utf8mb4")?.has("utf8mb4_uca1400_ai_ci")).toBe(true);
    expect(mariadb?.collations.get("utf8mb4")?.has("uca1400_ai_ci")).toBe(true);
    expect(parseMysqlServer(MYSQL_8_4)).toMatchObject({ dialect: "mysql", version: 80_413 });
  });

  test.each([
    ["nothing", ""],
    ["no server row", MYSQL_8_4.slice(MYSQL_8_4.indexOf("\n") + 1)],
    ["no version", MYSQL_8_4.replace("8.4.13", "unknown")],
    ["a list cut short", MYSQL_8_4.slice(0, 400)],
    ["a row of another shape", `${MYSQL_8_4}ERROR\n`],
    ["a missing value", `${MYSQL_8_4}collation\tx\tNULL VALUE\n`],
  ])("does not guess from %s", (_label, stdout) => {
    expect(parseMysqlServer(stdout)).toBeUndefined();
  });
});
