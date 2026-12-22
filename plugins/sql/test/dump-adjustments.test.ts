import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

import { adjustDumpStream, makeMysqlDumpAdjuster } from "../src/dump-adjustments.ts";
import { load } from "./support/load-dump.ts";
import { MARIADB_10_11, MYSQL_8_4 } from "./support/mysql-servers.ts";

const encode = (text: string) => new TextEncoder().encode(text);
const concat = (chunks: ReadonlyArray<Uint8Array>) => {
  const output = new Uint8Array(chunks.reduce((length, chunk) => length + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
};
const singleBytes = (input: Uint8Array) => Array.from(input, (byte) => Uint8Array.of(byte));
const adjust = (chunks: ReadonlyArray<Uint8Array>) => {
  const adjuster = makeMysqlDumpAdjuster("mariadb");
  return concat([...chunks.flatMap((chunk) => adjuster.push(chunk)), ...adjuster.end()]);
};

const SANDBOX = "/*!999999\\- enable the sandbox mode */";
const SANDBOX_M = "/*M!999999\\- enable the sandbox mode */";

describe("MySQL dump adjustments", () => {
  test.each([`${SANDBOX}\n`, `${SANDBOX} \r\n`, `${SANDBOX_M} \n`, `${SANDBOX_M}\r\n`])(
    "drops only the leading sandbox line (%j)",
    (line) => {
      const body = `SELECT 1;\n${line}`;
      expect(adjust([encode(line + body)])).toEqual(encode(body));
    },
  );

  test.each([
    [
      "versioned view security",
      "/*!50001 CREATE ALGORITHM=UNDEFINED */\r\n/*!50013 DEFINER=`prod`@`%` SQL SECURITY DEFINER */\r\n",
      "/*!50001 CREATE ALGORITHM=UNDEFINED */\r\n/*!50013 SQL SECURITY DEFINER */\r\n",
    ],
    [
      "separate executable comment",
      "/*!50003 CREATE*/ /*!50017 DEFINER=`we``ird`@`10.0.%`*/ /*!50003 TRIGGER t */\n",
      "/*!50003 CREATE*/ /*!50003 TRIGGER t */\n",
    ],
    [
      "single-quoted accounts with both escape forms",
      String.raw`CREATE DEFINER='o''ne'@'h\'ost' PROCEDURE p() SELECT 1;`,
      "CREATE PROCEDURE p() SELECT 1;",
    ],
    [
      "bare accounts in phpMyAdmin-style views",
      "cReAtE oR rEpLaCe aLgOrItHm=UNDEFINED dEfInEr=user_name.$:-@10.0.% SQL SECURITY DEFINER VIEW v AS SELECT 1;",
      "cReAtE oR rEpLaCe aLgOrItHm=UNDEFINED SQL SECURITY DEFINER VIEW v AS SELECT 1;",
    ],
    [
      "CURRENT_USER with and without parentheses",
      "CREATE DEFINER=CURRENT_USER() FUNCTION f() RETURNS INT RETURN 1;\nCREATE DEFINER=current_user EVENT e;",
      "CREATE FUNCTION f() RETURNS INT RETURN 1;\nCREATE EVENT e;",
    ],
  ])("removes definers from %s", (_label, input, expected) => {
    expect(adjust([encode(input)])).toEqual(encode(expected));
  });

  test("keeps the binlog read but drops both writes and the multiline GTID statement", () => {
    const read = "SET @MYSQLDUMP_TEMP_LOG_BIN = @@SESSION.SQL_LOG_BIN;\n";
    const input = [
      read,
      "SET @@SESSION.SQL_LOG_BIN= 0;\n",
      "\n-- GTID state at the beginning of the backup\n\n",
      "SET @@GLOBAL.GTID_PURGED=/*!80000 '+'*/ '3e11fa47-71ca-11e1-9e33-c80aa9429562:1-5,\n",
      "c0a80001-1111-2222-3333-444455556666:1-9';\n",
      "CREATE TABLE t (id int);\n",
      "sEt @@sEsSiOn.sQl_LoG_bIn = @MYSQLDUMP_TEMP_LOG_BIN;",
    ].join("");
    const left = ";\n\n-- GTID state at the beginning of the backup\n\n;\nCREATE TABLE t (id int);\n;";
    expect(adjust([encode(input)])).toEqual(encode(read + left));
  });

  test.each([
    ["LF", ";\n"],
    ["CRLF", ";\r\n"],
    ["same-line SQL", "; SELECT 1;\r\n"],
    ["horizontal space before LF", "; \n"],
    ["lone CR at EOF", ";\r"],
    ["unfinished at EOF", ""],
  ])("leaves everything from a replication statement's delimiter on (%s)", (_label, tail) => {
    const input = encode(`SET @@GLOBAL.GTID_PURGED='start,\n${"1-9,".repeat(300)}'${tail}`);
    expect(adjust(singleBytes(input))).toEqual(encode(tail));
  });

  test("is invariant at every possible two-chunk split", () => {
    const input = encode(
      `${SANDBOX_M} \r\nCREATE DEFINER=\`a\`@\`b\` PROCEDURE p();\r\n` +
        "SET @@GLOBAL.GTID_PURGED='a,\r\nb';\r\nSET @@SESSION.SQL_LOG_BIN=0; SELECT 1;\r\n" +
        "SET @@SESSION.SQL_LOG_BIN=0;\rSELECT 2;\r\nSELECT 3;",
    );
    const expected = encode("CREATE PROCEDURE p();\r\n;\r\n; SELECT 1;\r\n;\rSELECT 2;\r\nSELECT 3;");
    for (let split = 0; split <= input.length; split++) {
      expect(adjust([input.subarray(0, split), input.subarray(split)]), `split at ${split}`).toEqual(
        expected,
      );
    }
  });

  test.each(["", SANDBOX, SANDBOX.slice(0, 20), `${SANDBOX}  \n`, `${SANDBOX}; SELECT 1;\n`])(
    "preserves empty or inexact sandbox input (%j)",
    (input) => {
      const bytes = encode(input);
      expect(adjust(singleBytes(bytes))).toEqual(bytes);
    },
  );

  test("preserves every byte when no rule fires, including lookalikes", () => {
    const input = encode(
      "-- SET @@SESSION.SQL_LOG_BIN=0;\r\n" +
        "/* CREATE DEFINER=`a`@`b` PROCEDURE p() */\r\n" +
        "/*!50003 SET @@GLOBAL.GTID_PURGED='x' */;\n" +
        "SET @@SESSION.SQL_LOG_BIN_OTHER=0;\n" +
        "CREATE VIEW v AS SELECT 'DEFINER=`a`@`b`';\n" +
        "INSERT INTO t VALUES\n(1,'CREATE DEFINER=`a`@`b`');\n" +
        "CREATE DEFINER=`unfinished",
    );
    const output = adjust(singleBytes(input));
    expect(output).toHaveLength(input.length);
    expect(output).toEqual(input);
  });

  test("judges a line longer than the head limit by its head and passes the rest intact", () => {
    const body = "SET NEW.n = 1;".repeat(200);
    const trigger = `DELIMITER ;;\n/*!50003 CREATE*/ /*!50017 DEFINER=\`prod\`@\`%\`*/ /*!50003 TRIGGER t BEFORE INSERT ON t FOR EACH ROW BEGIN ${body} END */;;\r\nDELIMITER ;\n`;
    const longCreate = `CREATE TABLE t (${"c int, ".repeat(300)}d int);\n`;
    const input = encode(`${trigger}${longCreate}CREATE DEFINER=a@b PROCEDURE q()`);
    const expected = encode(
      `DELIMITER ;;\n/*!50003 CREATE*/ /*!50003 TRIGGER t BEFORE INSERT ON t FOR EACH ROW BEGIN ${body} END */;;\r\nDELIMITER ;\n${longCreate}CREATE PROCEDURE q()`,
    );
    expect(adjust([input])).toEqual(expected);
    expect(adjust(singleBytes(input))).toEqual(expected);
  });

  test("preserves non-UTF-8 bytes on both changed and unchanged candidate lines", () => {
    const latin1 = Uint8Array.of(0xc0, 0xe9, 0x81, 0xff);
    const body = concat([encode("FUNCTION `"), latin1, encode("`() RETURNS INT RETURN 1;\r\n")]);
    const untouched = concat([encode("SELECT '"), latin1, encode("';")]);
    const input = concat([encode("CREATE DEFINER=`"), latin1, encode("`@`%` "), body, untouched]);
    expect(adjust(singleBytes(input))).toEqual(concat([encode("CREATE "), body, untouched]));
  });

  test("reports fired rules in fixed order with current counts", () => {
    const adjuster = makeMysqlDumpAdjuster("mariadb");
    expect(adjuster.adjustments()).toEqual([]);
    adjuster.push(encode(`${SANDBOX}\n`));
    expect(adjuster.adjustments()).toEqual([{ kind: "sandbox-line", count: 1 }]);
    adjuster.push(encode("SET @@SESSION.SQL_LOG_BIN=0;\nCREATE DEFINER=a@b PROCEDURE p();\n"));
    adjuster.push(encode("SET @@GLOBAL.GTID_PURGED='a';\nCREATE DEFINER=c@d FUNCTION f()"));
    adjuster.end();
    expect(adjuster.adjustments()).toEqual([
      { kind: "sandbox-line", count: 1 },
      { kind: "definer", count: 2 },
      { kind: "replication", count: 2 },
    ]);
  });

  test.each(["mysqldump-8.4-objects.sql", "mariadb-dump-11.4-objects.sql"])(
    "edits only the expected object headers and sandbox line in %s",
    async (name) => {
      const input = await readFile(new URL(`./fixtures/dumps/${name}`, import.meta.url), "utf8");
      const expected = input
        .replace(`${SANDBOX_M} \n`, "")
        .replace("/*!50017 DEFINER=`produser`@`%`*/ ", "")
        .replace("/*!50117 DEFINER=`produser`@`%`*/ ", "")
        .replace("CREATE DEFINER=`we``ird`@`10.0.%` FUNCTION", "CREATE FUNCTION")
        .replace("CREATE DEFINER=`produser`@`%` PROCEDURE", "CREATE PROCEDURE")
        .replace("/*!50013 DEFINER=`produser`@`%` SQL SECURITY", "/*!50013 SQL SECURITY")
        .replace("/*!50013 DEFINER=`we``ird`@`10.0.%` SQL SECURITY", "/*!50013 SQL SECURITY");
      const output = adjust(singleBytes(encode(input)));
      expect(output).toEqual(encode(expected));
      expect(load(input, undefined).stopped).toBeUndefined();
      const insertRows = (text: string) =>
        text.split("\n").filter((line) => line.includes("(1,1,") || line.includes("(2,2,"));
      expect(insertRows(new TextDecoder().decode(output))).toEqual(insertRows(input));
    },
  );

  test("emits adjusted bytes from both transform and flush", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(encode(`${SANDBOX_M}\r\nSELECT 1;\r\nCRE`));
        controller.enqueue(encode("ATE DEFINER=a@b PROCEDURE p()"));
        controller.close();
      },
    }).pipeThrough(adjustDumpStream(makeMysqlDumpAdjuster("mariadb")));
    expect(new Uint8Array(await new Response(stream).arrayBuffer())).toEqual(
      encode("SELECT 1;\r\nCREATE PROCEDURE p()"),
    );
  });
});

const NO_ESCAPES = "SET sql_mode='NO_BACKSLASH_ESCAPES';\n";
const definer = (value: string) => `CREATE DEFINER=a@b VIEW v AS SELECT ${value};\n`;

describe("statements that are not what they look like", () => {
  test("a definer only another server reads belongs to a statement that changes the session", () => {
    const set = `/*!80000 CREATE*/ /*!80000 DEFINER=a@b*/ ${NO_ESCAPES}`;
    const row = "INSERT INTO t VALUES ('\\'),('CREATE DEFINER=a@b VIEW v');\n";
    for (const chunks of ["one", "bytes"] as const)
      expect(load(set + row + definer("1"), MARIADB_10_11, chunks)).toMatchObject({
        text: `${set}${row}CREATE VIEW v AS SELECT 1;\n`,
        adjustments: [{ kind: "definer", count: 1 }],
        stopped: undefined,
      });
  });

  test("Sequel Ace writes a space before the end of each version comment", () => {
    const trigger = "/*!50003 TRIGGER `t` BEFORE INSERT ON `a` FOR EACH ROW SET NEW.b = 1 */;;\n";
    const dump = `DELIMITER ;;\n/*!50003 CREATE */ /*!50017 DEFINER=\`a\`@\`b\` */ ${trigger}DELIMITER ;\n`;
    for (const answer of [MYSQL_8_4, MARIADB_10_11, undefined])
      expect(load(dump, answer)).toMatchObject({
        text: `DELIMITER ;;\n/*!50003 CREATE */ ${trigger}DELIMITER ;\n`,
        adjustments: [{ kind: "definer", count: 1 }],
        stopped: undefined,
      });
  });

  test("a replication statement that never ends stays whole", () => {
    const set = `SET @@GLOBAL.GTID_PURGED='${"a".repeat(4_300_000)}`;
    for (const dump of [set, `${set}';\nSELECT 1;\n`, "SET @@SESSION.SQL_LOG_BIN='0;\nSELECT 1;\n"])
      for (const chunks of ["one", 65_536] as const) {
        const { text, adjustments } = load(dump, MYSQL_8_4, chunks);
        expect(text === dump).toBe(true);
        expect(adjustments).toEqual([]);
      }
  });

  test("a dollar quote that opens past the reading limit still stops a replication statement", () => {
    const dump = `SET @@GLOBAL.GTID_PURGED='${"a".repeat(2000)}' $x$ ; $x$;\nSELECT 1;\n`;
    for (const chunks of ["one", "bytes"] as const)
      expect(load(dump, MYSQL_8_4, chunks)).toMatchObject({
        text: dump,
        adjustments: [],
        stopped: { reason: "dollar-quote", byte: 1 },
      });
  });

  test("an answer Lando cannot parse does not keep statements the app user may not run", () => {
    const gated = (version: string) => `/*!${version} SET NAMES utf8mb4 */;\n`;
    const dump = `${gated("50503")}SET @@SESSION.SQL_LOG_BIN=0;\nSET @@GLOBAL.GTID_PURGED=/*!80000 '+'*/ 'x';\n${definer("1")}`;
    for (const client of ["mysql", "mariadb"] as const)
      expect(load(dump, undefined, "one", client)).toMatchObject({
        text: `${gated("50503")};\n;\nCREATE VIEW v AS SELECT 1;\n`,
        stopped: undefined,
      });
    for (const client of ["mysql", "mariadb"] as const)
      expect(load(gated("50699") + definer("1"), undefined, "one", client).stopped).toBeUndefined();
    // A MySQL client skips `/*M!`; a MariaDB server may be older than the version it names.
    const later = `/*M!110400 ${NO_ESCAPES.trim().slice(0, -1)} */;\n`;
    expect(load(later + definer("1"), undefined, "one", "mysql").text).toBe(
      `${later}CREATE VIEW v AS SELECT 1;\n`,
    );
    expect(load(later + definer("1"), undefined, "one", "mariadb")).toMatchObject({
      text: later + definer("1"),
      stopped: { reason: "session-change", byte: 1 },
    });
  });
});

describe("where reading stops", () => {
  const before = "SELECT 1;\r\n";
  test.each([
    ["session-change", "SET sql_mode=CONCAT('','');"],
    ["unknown-charset", "SET NAMES swe7;"],
    ["unknown-statement", "IF 1 THEN SELECT 1;"],
    ["unknown-statement", "EXECUTE IMMEDIATE 'SELECT 1';"],
    ["client-command", "SELECT 1 \\! true\n;"],
    ["ambiguous-quote", 'SET sql_mode=ANSI_QUOTES; SELECT "a\\"";'],
    ["dollar-quote", "SELECT $$a$$;"],
  ] as const)("%s names the statement and leaves the rest alone (%s)", (reason, statement) => {
    const dump = `${before}${statement}\n${definer("1")}`;
    const start = dump.indexOf(statement.split("; ").at(-1) ?? "");
    for (const chunks of ["one", "bytes"] as const)
      expect(load(dump, MYSQL_8_4, chunks)).toMatchObject({
        text: dump,
        adjustments: [],
        stopped: { reason, byte: start + 1 },
      });
  });

  test.each(["\n\n", "\n\n-- Dump completed on 2026-12-21\n", " # a\r\n/* b;\n* c */\n--"])(
    "blanks and comments after the last statement are not left unread (%j)",
    (rest) => {
      const dump = `SELECT 1;\nSET sql_mode=@unknown;${rest}`;
      for (const chunks of ["one", "bytes"] as const) {
        expect(load(dump, MYSQL_8_4, chunks)).toMatchObject({ text: dump, stopped: undefined });
        for (const sql of ["SELECT 2", "/*!40101 SET SQL_NOTES=1 */"])
          expect(load(`${dump}\n${sql};`, MYSQL_8_4, chunks).stopped).toEqual({
            reason: "session-change",
            byte: 11,
          });
      }
    },
  );

  test.each(["SET SESSION sql_mode='NO_BACKSLASH_ESCAPES'", "CALL p()", "SELECT 1"])(
    "reading stops at SET STATEMENT, which runs another statement (%s)",
    (inner) => {
      const dump =
        `SET STATEMENT max_statement_time=10 FOR ${inner};\nINSERT INTO t VALUES ('\\', ';\n` +
        "CREATE TABLE fake (c TEXT) COLLATE=utf8mb4_0900_ai_ci;\n-- ');\n";
      for (const chunks of ["one", "bytes"] as const)
        expect(load(dump, MARIADB_10_11, chunks)).toMatchObject({
          text: dump,
          adjustments: [],
          stopped: { reason: "session-change", byte: 1 },
        });
    },
  );

  const quiet = "SET sql_mode='NO_BACKSLASH_ESCAPES'";
  test.each([
    // The server ends a statement at `;` whatever the client's delimiter is.
    ["unknown-statement", "SET @@SESSION.SQL_LOG_BIN=0; INSERT INTO t VALUES (99)"],
    ["unknown-statement", `SET NAMES utf8mb4; ${quiet}`],
    ["unknown-statement", `${quiet}; SELECT 1`],
    ["unknown-statement", `CREATE TABLE u (begin int); ${quiet}`],
    ["unknown-statement", `CREATE TRIGGER r BEFORE INSERT ON t FOR EACH ROW SET NEW.a = 1; ${quiet}`],
    ["unknown-statement", `CREATE TABLE begin (a int); ${quiet}`],
    ["unknown-statement", `CREATE VIEW v AS SELECT 1 AS begin; ${quiet}`],
    ["unknown-statement", `CREATE VIEW v AS SELECT 'x' package; ${quiet}`],
    ["unknown-statement", `CREATE PROCEDURE p() SELECT 1 begin; ${quiet}`],
    // Lando reads no bodies, so what could change the session after a semicolon stops the reading.
    ["session-change", `CREATE PROCEDURE p() BEGIN SELECT 1; END; ${quiet}; SELECT CASE 1 WHEN 1 THEN 2 END`],
    ["session-change", "CREATE PROCEDURE p() BEGIN SELECT 1; SET `sql_mode`=''; END"],
    ["session-change", "CREATE PROCEDURE p() BEGIN SELECT 1; SET @a=1, NAMES gbk; END"],
    ["session-change", "CREATE PROCEDURE p() BEGIN SELECT 1; SET CHARACTER SET gbk; END p"],
    ["session-change", `CREATE PROCEDURE p() BEGIN SELECT 1; EXECUTE IMMEDIATE "${quiet}"; END`],
    // What a prepared statement does has to be known before anything can run it by name.
    ["unknown-statement", `PREPARE s FROM '${quiet.replaceAll("'", "''")}'`],
    ["unknown-statement", "PREPARE s FROM @unknown"],
    // A quote in such a comment means nothing to a server that skips it.
    ["ambiguous-quote", `INSERT INTO t VALUES ('x', 'y' /*!99999 ' */); ${quiet}; -- '\n`],
    ["ambiguous-quote", "INSERT INTO t VALUES (1 /*!50705 -- */\n)"],
    ["ambiguous-quote", "INSERT INTO t VALUES (1 /*!50705 , @m := 2 */)"],
    ["ambiguous-quote", "INSERT INTO t VALUES (1 /*!50705 /* */ , 2 */)"],
    ["ambiguous-quote", `INSERT INTO t VALUES (1 /*!50705 ${"0".repeat(2000)} */)`],
    ["unknown-statement", `/*!50003 CREATE PROCEDURE p() IF 1 THEN SELECT 1; END IF */; ${quiet}`],
    // Only the server takes a comment to start here.
    ["ambiguous-quote", "SET sql_mode='' --\x01 , sql_mode='NO_BACKSLASH_ESCAPES'"],
    ["ambiguous-quote", "INSERT INTO t VALUES (1 --\x7f'\n)"],
    // The server reads these names in a way of its own.
    ["session-change", "SET @'\\m'='NO_BACKSLASH_ESCAPES'"],
    ["session-change", "SET @`caf\u00e9`='NO_BACKSLASH_ESCAPES'"],
    ["session-change", "SET @a\u00e9='NO_BACKSLASH_ESCAPES'"],
    ["session-change", "SET sql_mode='MSSQL'"],
    ["unknown-statement", `EXECUTE IMMEDIATE '${quiet.replaceAll("'", "''")}'`],
    ["unknown-statement", "EXECUTE immediate USING @a"],
    // A value that does something itself is not one the dump tools write.
    ["session-change", "SET @@SESSION.SQL_LOG_BIN=LAST_INSERT_ID(1), sql_mode=@x"],
    // MariaDB's client runs `USE` itself and drops what follows the name.
    ["unknown-statement", `USE app ; ${quiet}`],
    // Both clients drop the line break after such a line, which makes a comment of `-` and `-` here.
    ["session-change", `${quiet}, @a = (SELECT 1 AS\ndelimiter) -\n- 1, sql_mode = '';`],
  ] as const)("%s, because the server could read it differently: %s", (reason, statement) => {
    const start = "PREPARE immediate FROM 'SELECT 1'//\nSET @m=@@sql_mode//\n";
    const dump = `DELIMITER //\n${start}${statement} //\nDELIMITER ;\n${definer("1")}`;
    for (const chunks of ["one", "bytes"] as const)
      expect(load(dump, MARIADB_10_11, chunks)).toMatchObject({
        text: dump,
        adjustments: [],
        stopped: { reason, byte: dump.indexOf(statement) + 1 },
      });
  });

  test.each([
    "BEGIN IF NEW.a THEN SET NEW.b = IF(NEW.a, 1, 2); ELSEIF 1 THEN SET NEW.b = 1; END IF; END",
    "BEGIN lp: LOOP LEAVE lp; END LOOP lp; WHILE 0 DO SET NEW.b = 1; END WHILE; REPEAT SET NEW.b = REPEAT('a', 2); UNTIL 1 END REPEAT; END",
    "BEGIN CASE NEW.a WHEN 1 THEN SET NEW.b = CASE WHEN 1 THEN 2 END; ELSE BEGIN END; END CASE; END; ",
    "BEGIN SET NEW.end = 1; DROP TEMPORARY TABLE IF EXISTS x; SET NEW.end = 2; END",
    "BEGIN SET NEW.a = 1; SELECT end, `end` INTO @a, @b FROM x; END",
    "BEGIN FOR i IN 1..3 DO SET NEW.b = i; END FOR; END",
    "BEGIN DECLARE EXIT HANDLER FOR SQLEXCEPTION BEGIN ROLLBACK; END; SET NEW.b = CONVERT(NEW.a USING utf8mb4); END",
    "BEGIN SET NEW.a = CAST(NEW.b AS CHAR CHARACTER SET utf8mb4); END",
    "IF (NEW.a) AND (NEW.b) THEN SET NEW.b = 1; SET NEW.a = 1; END IF",
  ])("goes on after a trigger with the body %s", (body) => {
    const trigger = `TRIGGER r BEFORE INSERT ON t FOR EACH ROW ${body}`;
    const dump = `DELIMITER ;;\nCREATE DEFINER=a@b ${trigger};;\nDELIMITER ;\n`;
    expect(load(dump + definer("1"), MYSQL_8_4)).toMatchObject({
      text: `${dump.replace("DEFINER=a@b ", "")}CREATE VIEW v AS SELECT 1;\n`,
      stopped: undefined,
    });
  });

  test.each([
    ["the default delimiter", ";", "INSERT INTO t VALUES (1 /*!50705 ; */)"],
    ["a word for a delimiter", "go", "INSERT INTO t VALUES (1 /*!50705 , go */)"],
    ["a delimiter that ends the comment", "*/", "INSERT INTO t VALUES (1 /*!50705 , 2 "],
  ])("stops at a version comment that could hold %s", (_, delimiter, statement) => {
    const dump = `DELIMITER ${delimiter}\n${statement} ${delimiter}\n${definer("1")}`;
    for (const chunks of ["one", "bytes"] as const)
      expect(load(dump, MYSQL_8_4, chunks)).toMatchObject({
        text: dump,
        stopped: { reason: "ambiguous-quote", byte: dump.indexOf("INSERT") + 1 },
      });
  });

  test("goes on after a version comment that reads the same run or skipped, as in Sakila's rows", () => {
    const rows = [
      "(1,'a',/*!50705 0x0000000001010000003E0A325D63345CC0,*/'x')",
      "(2,'b' /*!80000 , f(1.5) +\r\n2 */, 'y')",
      "(3 /*M!100100 , 4 */)",
    ];
    const dump = `INSERT INTO address VALUES ${rows.join(",\n")};\n`;
    for (const answer of [MYSQL_8_4, MARIADB_10_11, undefined])
      for (const chunks of ["one", "bytes"] as const)
        expect(load(dump + definer("1"), answer, chunks)).toMatchObject({
          text: `${dump}CREATE VIEW v AS SELECT 1;\n`,
          stopped: undefined,
        });
  });

  test("follows the statements the server finds in one the client sends whole", () => {
    // People write `;` and the delimiter after a statement, or change the delimiter one statement early.
    const dump = (clause: string) =>
      "DELIMITER $$\nDROP PROCEDURE IF EXISTS p;$$\nSET SQL_MODE=0;$$\nDROP VIEW IF EXISTS w;\nUSE app;\n-- Next\n" +
      `CREATE ${clause}PROCEDURE p() BEGIN SELECT 1; END;\n$$\nDELIMITER ;\n`;
    for (const chunks of ["one", "bytes"] as const) {
      expect(load(dump("DEFINER=a@b ") + definer("1"), MYSQL_8_4, chunks)).toMatchObject({
        text: `${dump("")}CREATE VIEW v AS SELECT 1;\n`,
        stopped: undefined,
      });
      // The client takes `DELIMITER` for SQL here, and `CALL` hides nothing by coming second.
      for (const statement of ["DELIMITER ;\n", "CALL p()$$\nDELIMITER ;\n"]) {
        const unsafe = `DELIMITER $$\nSELECT 1;\n${statement}${definer("1")}`;
        expect(load(unsafe, MYSQL_8_4, chunks)).toMatchObject({
          text: unsafe,
          stopped: { reason: "unknown-statement", byte: unsafe.indexOf(statement) + 1 },
        });
      }
    }
  });

  test("a semicolon before a delimiter that looks like a comment stops the reading", () => {
    for (const delimiter of ["##", "#", "--"]) {
      const statement = `DROP PROCEDURE IF EXISTS p;${delimiter} ${quiet}${delimiter}\n`;
      const dump = `DELIMITER ${delimiter}\n${statement}DELIMITER ;\n${definer("1")}`;
      for (const chunks of ["one", "bytes"] as const)
        expect(load(dump, MYSQL_8_4, chunks)).toMatchObject({
          text: dump,
          stopped: { reason: "unknown-statement", byte: dump.indexOf("DROP") + 1 },
        });
    }
  });

  test("the sandbox line goes after one byte order mark, as Windows editors write it", () => {
    for (const line of [SANDBOX, SANDBOX_M])
      for (const chunks of ["one", "bytes"] as const) {
        expect(load(`\ufeff${line}\r\nSELECT 1;\n`, MYSQL_8_4, chunks)).toMatchObject({
          text: "\ufeffSELECT 1;\n",
          adjustments: [{ kind: "sandbox-line", count: 1 }],
        });
        // The client skips only one.
        const twice = `\ufeff\ufeff${line}\nSELECT 1;\n`;
        expect(load(twice, MYSQL_8_4, chunks)).toMatchObject({ text: twice, adjustments: [] });
      }
    for (const chunks of ["one", "bytes"] as const)
      expect(load("\ufeff", MYSQL_8_4, chunks).text).toBe("\ufeff");
  });

  test("goes on after a MariaDB package", () => {
    const body = (head: string) =>
      `DELIMITER ;;\nCREATE ${head}PACKAGE "p" AS PROCEDURE r(); END ;;\n` +
      `CREATE ${head}PACKAGE BODY "p" AS PROCEDURE r() AS BEGIN SELECT 1; END; END ;;\nDELIMITER ;\n`;
    const mode = "SET sql_mode='ORACLE';\n";
    expect(load(mode + body('DEFINER="a"@"b" '), MARIADB_10_11)).toMatchObject({
      text: mode + body(""),
      stopped: undefined,
    });
  });

  test("a query with thousands of calls takes time in proportion to its length", () => {
    const calls = Array.from({ length: 20_000 }, (_, index) => `IF(a > ${index}, 1, 2) AS c${index}`);
    const dump = `CREATE DEFINER=a@b VIEW v AS SELECT ${calls.join(", ")} FROM t;\n`;
    const start = performance.now();
    expect(load(dump, MYSQL_8_4).text === dump.replace("DEFINER=a@b ", "")).toBe(true);
    // It took 19 seconds when each call was compared with all others.
    expect(performance.now() - start).toBeLessThan(4000);
  });

  test("MySQL ends a MariaDB comment at the first `*/`, as it does any comment", () => {
    const dump = `SET @x = 1 /*M!1 /* */ , sql_mode='NO_BACKSLASH_ESCAPES' -- */\n;\nINSERT INTO t VALUES ('\\'); ${definer("1")}`;
    expect(load(dump, MYSQL_8_4)).toMatchObject({
      text: dump.replace("DEFINER=a@b ", ""),
      stopped: undefined,
    });
  });

  test.each([
    "IF(@a IS NULL, 'SELECT 1', 'SET sql_mode=1')",
    "IF(@a, 'SELECT 1' 'x', 'SELECT 2')",
    "IFNULL(@a DIV NULL, 'SELECT 1')",
    "IFNULL(@a, 'SELECT 1', 'SELECT 2')",
  ])("a statement prepared from %s stops the reading, because its value isn't known", (value) => {
    const dump = `SET @a='SELECT 1';\nSET @s=${value};\nPREPARE s FROM @s;\n${definer("1")}`;
    expect(load(dump, MYSQL_8_4)).toMatchObject({
      text: dump,
      stopped: { reason: "unknown-statement", byte: dump.indexOf("PREPARE") + 1 },
    });
  });

  test.each([
    "SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED",
    "SET LOCAL TRANSACTION READ ONLY",
    "SET GLOBAL TRANSACTION ISOLATION LEVEL SERIALIZABLE, READ WRITE",
    "SET TRANSACTION READ WRITE",
  ])("goes on after %s", (statement) => {
    expect(load(`${statement};\n${definer("1")}`, MYSQL_8_4)).toMatchObject({
      text: `${statement};\nCREATE VIEW v AS SELECT 1;\n`,
      stopped: undefined,
    });
  });

  // With `--comments`, most clients read `DELIMITER` after such text as SQL (ERROR 1064).
  test.each([
    ["a block comment", "/* triggers */\nDELIMITER //\n", "/* triggers */\n;\nDELIMITER //\n"],
    ["a line of blanks", "SELECT 1;\n  \t\nDELIMITER //\n", "SELECT 1;\n  \t\n;\nDELIMITER //\n"],
    [
      "its own delimiter",
      "DELIMITER //\nSELECT 1//\n/* x */\r\nDELIMITER ;\n",
      "DELIMITER //\nSELECT 1//\n/* x */\r\n//\nDELIMITER ;\n",
    ],
    ["USE without a delimiter", "/* x */\nUSE app\n", "/* x */\n;\nUSE app\n"],
    ["a line comment", "-- x\n# y\nDELIMITER //\n", undefined],
    ["empty lines", "SELECT 1;\n\r\n\nDELIMITER //\n", undefined],
    ["blanks at the end of a line", "SELECT 1;  \nDELIMITER //\n", undefined],
    ["a line Lando stops at", "/* x */\nDELIMITER ================\nSELECT 1;\n", undefined],
  ])("ends what the client holds before a command for it: %s", (_label, dump, expected = dump) => {
    for (const answer of [MYSQL_8_4, MARIADB_10_11, undefined])
      for (const chunks of ["one", "bytes"] as const)
        expect(load(dump, answer, chunks)).toMatchObject({ text: expected, adjustments: [] });
  });

  test("a statement that is several and too long to hold stops the reading", () => {
    const dump = `DELIMITER //\nCREATE TABLE a (b int); ${quiet}; SELECT '${"x".repeat(4_300_000)}'//\n${definer("1")}`;
    for (const chunks of ["one", 65_536] as const) {
      const { text, stopped } = load(dump, MYSQL_8_4, chunks);
      expect(text === dump).toBe(true);
      expect(stopped).toEqual({ reason: "unknown-statement", byte: 14 });
    }
  });

  test("a replication setting written with a word goes too", () => {
    for (const value of ["OFF", "on", "FALSE", "DEFAULT"])
      expect(load(`SET @@SESSION.SQL_LOG_BIN=${value};\n`, MYSQL_8_4)).toMatchObject({
        text: ";\n",
        adjustments: [{ kind: "replication", count: 1 }],
      });
  });

  test("a replication setting with a value of its own making stays", () => {
    const dump = "SET @@SESSION.SQL_LOG_BIN=LAST_INSERT_ID(1);\nSET @@GLOBAL.GTID_PURGED=@a:=1;\n";
    expect(load(dump, MARIADB_10_11)).toMatchObject({ text: dump, adjustments: [], stopped: undefined });
  });

  test("a dropped statement does not pull a client command onto the line before it", () => {
    const rest = "\nDELIMITER //\nINSERT INTO t VALUES (2)//\nDELIMITER ;\n";
    const before = "CREATE TEMPORARY TABLE t (a int);";
    expect(load(`${before}SET @@SESSION.SQL_LOG_BIN=0;${rest}`, MARIADB_10_11).text).toBe(
      `${before};${rest}`,
    );
  });

  test("a delimiter longer than the clients keep stops the reading", () => {
    const dump = (length: number) =>
      `DELIMITER ${"=".repeat(length)}\nSET @@SESSION.SQL_LOG_BIN=0${"=".repeat(15)}\n` +
      `CREATE TABLE t (a int)${"=".repeat(15)}\n`;
    for (const chunks of ["one", "bytes"] as const) {
      expect(load(dump(16), MARIADB_10_11, chunks)).toMatchObject({
        text: dump(16),
        stopped: { reason: "client-command", byte: 1 },
      });
      expect(load(dump(15), MARIADB_10_11, chunks)).toMatchObject({
        adjustments: [{ kind: "replication", count: 1 }],
        stopped: undefined,
      });
    }
  });
});

describe("text that only looks like it touches the session", () => {
  test("a view and trigger that use '@' keep every definer editable", async () => {
    const dump = await readFile(
      new URL("./fixtures/dumps/mysqldump-8.4-at-signs.sql", import.meta.url),
      "utf8",
    );
    const expected = dump
      .replaceAll("/*!50013 DEFINER=`produser`@`%` SQL SECURITY", "/*!50013 SQL SECURITY")
      .replace("/*!50017 DEFINER=`produser`@`%`*/ ", "");
    for (const answer of [MYSQL_8_4, undefined])
      for (const chunks of ["one", "bytes"] as const)
        expect(load(dump, answer, chunks)).toMatchObject({
          text: expected,
          adjustments: [{ kind: "definer", count: 3 }],
          stopped: undefined,
        });
  });

  test.each([
    ["@m", "INSERT INTO t VALUES (@m := 'x')"],
    ["@m", "SELECT 'NO_BACKSLASH_ESCAPES' INTO @m"],
    ["@m", "SELECT 'NO_BACKSLASH_ESCAPES' INTO @`M`"],
    ["@m", "EXECUTE s USING @m := 'NO_BACKSLASH_ESCAPES'"],
    ["@a.b", "SELECT 'NO_BACKSLASH_ESCAPES' INTO @A.b"],
    ["@a.b", "INSERT INTO t VALUES (@`a.b` := 'x')"],
    ["@`a.b`", "CREATE TRIGGER r BEFORE INSERT ON t FOR EACH ROW SET @a.b = 'x'"],
    // The name can be spelled in ways Lando does not read, so it could be any.
    ["@m", "SELECT 'NO_BACKSLASH_ESCAPES' INTO @'\\m'"],
    ["@m", "SELECT 'NO_BACKSLASH_ESCAPES' INTO @`m `"],
    ["@cafe", "SELECT 'NO_BACKSLASH_ESCAPES' INTO @caf\u00e9"],
    ["@m", `SELECT 1 INTO @${"m".repeat(65)}`],
  ])("a mode saved in %s is not trusted after %s", (variable, statement) => {
    const restore = `SET sql_mode=${variable};\n`;
    const dump = `SET ${variable}=@@sql_mode;\n${statement};\n${restore}${definer("1")}`;
    for (const chunks of ["one", "bytes"] as const)
      expect(load(dump, MARIADB_10_11, chunks)).toMatchObject({
        text: dump,
        stopped: { reason: "session-change", byte: Buffer.from(dump).indexOf(restore) + 1 },
      });
  });

  test("a mode saved in a variable with dots comes back, and a plain SET of it is followed", () => {
    const dump =
      "SET @a.b=@@sql_mode, sql_mode='';\nSET sql_mode=@`A.B`;\nSET @`a.b`='NO_BACKSLASH_ESCAPES';\n";
    const rest = "SET sql_mode=IFNULL(@a.b, '');\nINSERT INTO t VALUES ('\\');\n";
    for (const chunks of ["one", "bytes"] as const)
      expect(load(dump + rest + definer("1"), MARIADB_10_11, chunks)).toMatchObject({
        text: `${dump}${rest}CREATE VIEW v AS SELECT 1;\n`,
        stopped: undefined,
      });
  });

  test("a delimiter right after a variable is not part of its name", () => {
    for (const delimiter of ["$$", "go"]) {
      const dump = `SET @m=@@sql_mode;\nDELIMITER ${delimiter}\nSELECT 'x' INTO @m${delimiter}\nSET sql_mode=@m${delimiter}\nSELECT 1${delimiter}\n`;
      for (const chunks of ["one", "bytes"] as const)
        expect(load(dump, MARIADB_10_11, chunks).stopped).toEqual({
          reason: "session-change",
          byte: dump.indexOf("SET sql_mode") + 1,
        });
    }
  });

  test("a HeidiSQL dump restores its settings without a stop", async () => {
    // HeidiSQL ends its lines as Windows does.
    const dump = (
      await readFile(new URL("./fixtures/dumps/heidisql.sql", import.meta.url), "utf8")
    ).replaceAll("\n", "\r\n");
    for (const answer of [MYSQL_8_4, MARIADB_10_11, undefined])
      expect(load(`${dump}${definer("1")}`, answer)).toMatchObject({
        text: `${dump}CREATE VIEW v AS SELECT 1;\n`,
        stopped: undefined,
      });
    const unsaved = dump.replace("@OLD_SQL_MODE=@@SQL_MODE, ", "");
    expect(load(unsaved, MYSQL_8_4).stopped).toMatchObject({ reason: "session-change" });
  });

  test.each([
    "SET @other=':'",
    "SET @other='@' 'm'",
    "SET @other='@m', @more=1",
    "SELECT @@version, @@session.sql_mode",
    "PREPARE s FROM 'SELECT ''@m sql_mode'', \"CALL p()\"';\nEXECUTE s",
    "/*!80000 SET @other='sql_mode names CALL' */",
    "/*!80000 SET @other=('sql_mode' = 'names') */",
    "ALTER USER 'app'@'caf\u00e9' ACCOUNT LOCK",
    // Another variable, in a statement that goes through unread and in one that is held.
    "INSERT INTO c VALUES (@pid, 'x'), (@`p.id`, @'m.m'), (@m2, @m$)",
    "SELECT MAX(id), 1 INTO @x, @m.m FROM t",
    "SELECT @n := @n + 1 FROM t",
    "CREATE TRIGGER r BEFORE INSERT ON t FOR EACH ROW SET NEW.who = IFNULL(@app.user, @m.m)",
    "SET @m.m='x', @`m.x`=1",
    "EXECUTE s USING @x, @m.m",
  ])("a saved mode survives %s", (statement) => {
    const dump = `SET @m=@@sql_mode;\n${statement};\nSET sql_mode=@m;\n`;
    for (const chunks of ["one", "bytes"] as const)
      expect(load(dump + definer("1"), undefined, chunks, "mysql")).toMatchObject({
        text: `${dump}CREATE VIEW v AS SELECT 1;\n`,
        stopped: undefined,
      });
  });

  test("mode names with digits are modes, and DB2 turns on ANSI quotes", () => {
    const row = "INSERT INTO t VALUES ('a\\'\"');\n";
    for (const mode of ["MYSQL40", "MYSQL323,NO_ENGINE_SUBSTITUTION"]) {
      const dump = `SET sql_mode='${mode}';\n${row}`;
      expect(load(dump + definer("1"), MARIADB_10_11)).toMatchObject({
        text: `${dump}CREATE VIEW v AS SELECT 1;\n`,
        stopped: undefined,
      });
    }
    const db2 = `SET sql_mode='DB2';\nSELECT "a\\"";\n`;
    expect(load(db2 + definer("1"), MARIADB_10_11).stopped).toMatchObject({ reason: "ambiguous-quote" });
    expect(load("SET sql_mode=1073741824;\nSELECT 1;\n", MARIADB_10_11).stopped).toMatchObject({
      reason: "session-change",
    });
  });

  test("a removed definer leaves the words around it apart", () => {
    for (const [from, to] of [
      ["CREATE/*!50017 DEFINER=a@b*/VIEW v AS SELECT 1", "CREATE VIEW v AS SELECT 1"],
      ["CREATE/*!50017 DEFINER=a@b*/ VIEW v AS SELECT 1", "CREATE VIEW v AS SELECT 1"],
      ["CREATE/*!50017 DEFINER=a@b*/\nVIEW v AS SELECT 1", "CREATE\nVIEW v AS SELECT 1"],
      [
        "/*!50003 CREATE*//*!50017 DEFINER=a@b*//*!50003 VIEW v AS SELECT 1*/",
        "/*!50003 CREATE*//*!50003 VIEW v AS SELECT 1*/",
      ],
    ] as const)
      expect(load(from, MYSQL_8_4).text).toBe(to);
  });
});

describe("the source database's name", () => {
  const alter = (name: string) =>
    `ALTER DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci ;\n`;

  test.each(["`prod`", "`pr``od`", "`caf\u00e9-1`"])("%s goes from the tools' ALTER DATABASE", (name) => {
    for (const chunks of ["one", "bytes"] as const)
      expect(load(alter(name), MYSQL_8_4, chunks)).toMatchObject({
        text: alter(""),
        adjustments: [{ kind: "database-name", count: 1 }],
      });
  });

  test("goes from double quotes where the SQL mode makes them a name", () => {
    const mode = "SET sql_mode='ANSI_QUOTES';\n";
    expect(load(mode + alter('"prod"'), MYSQL_8_4).text).toBe(mode + alter(""));
  });

  test("goes together with a collation the server lacks", () => {
    const dump = "ALTER DATABASE `prod` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin ;";
    expect(load(dump, MARIADB_10_11)).toMatchObject({
      text: "ALTER DATABASE  CHARACTER SET utf8mb4 COLLATE utf8mb4_nopad_bin ;",
      adjustments: [{ kind: "database-name", count: 1 }, { kind: "collation" }],
    });
  });

  test.each([
    ["the database the dump loads into", alter("`caf\u00e9`")],
    ["an unquoted name", alter("prod")],
    // Double quotes make a string unless the SQL mode says otherwise.
    ["a string", alter('"prod"')],
    // The current database may no longer be the one the dump loads into.
    ["a dump that picks a database", `USE other;\n${alter("`prod`")}`],
    ["a dump that picks one for the server", `/*!40000 USE other */;\n${alter("`prod`")}`],
    ["another order", "ALTER DATABASE `prod` COLLATE utf8mb4_general_ci CHARACTER SET utf8mb4;"],
    ["one option", "ALTER DATABASE `prod` COLLATE utf8mb4_general_ci;"],
    ["more options", "ALTER DATABASE `prod` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin ENCRYPTION 'N';"],
    ["another statement", "CREATE DATABASE `prod` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;"],
  ])("stays in %s", (_label, dump) => {
    expect(load(dump, MYSQL_8_4, "one", "mysql", "caf\u00e9")).toMatchObject({ text: dump, adjustments: [] });
  });
});
