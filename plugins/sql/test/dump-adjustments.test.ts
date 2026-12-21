import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

import { adjustDumpStream, makeMysqlDumpAdjuster } from "../src/dump-adjustments.ts";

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
  const adjuster = makeMysqlDumpAdjuster();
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
      "/*!50013 DEFINER=`prod`@`%` SQL SECURITY DEFINER */\r\n",
      "/*!50013 SQL SECURITY DEFINER */\r\n",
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
    const body = "\n-- GTID state at the beginning of the backup\n\nCREATE TABLE t (id int);\n";
    const input = [
      read,
      "SET @@SESSION.SQL_LOG_BIN= 0;\n",
      "\n-- GTID state at the beginning of the backup\n\n",
      "SET @@GLOBAL.GTID_PURGED=/*!80000 '+'*/ '3e11fa47-71ca-11e1-9e33-c80aa9429562:1-5,\n",
      "c0a80001-1111-2222-3333-444455556666:1-9';\n",
      "CREATE TABLE t (id int);\n",
      "sEt @@sEsSiOn.sQl_LoG_bIn = @MYSQLDUMP_TEMP_LOG_BIN;",
    ].join("");
    expect(adjust([encode(input)])).toEqual(encode(read + body));
  });

  test.each([
    ["LF", ";\n", ""],
    ["CRLF", ";\r\n", ""],
    ["same-line SQL", "; SELECT 1;\r\n", " SELECT 1;\r\n"],
    ["horizontal space before LF", "; \n", " \n"],
    ["lone CR at EOF", ";\r", "\r"],
    ["unfinished at EOF", "", ""],
  ])("preserves exactly the replication statement suffix (%s)", (_label, tail, expected) => {
    const input = encode(`SET @@GLOBAL.GTID_PURGED='start,\n${"1-9,".repeat(300)}${tail}`);
    expect(adjust(singleBytes(input))).toEqual(encode(expected));
  });

  test("is invariant at every possible two-chunk split", () => {
    const input = encode(
      `${SANDBOX_M} \r\nCREATE DEFINER=\`a\`@\`b\` PROCEDURE p()\r\n` +
        "SET @@GLOBAL.GTID_PURGED='a,\r\nb';\r\nSET @@SESSION.SQL_LOG_BIN=0; SELECT 1;\r\n" +
        "SET @@SESSION.SQL_LOG_BIN=0;\rSELECT 2;\r\nSELECT 3;",
    );
    const expected = encode("CREATE PROCEDURE p()\r\n SELECT 1;\r\n\rSELECT 2;\r\nSELECT 3;");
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
    const trigger = `/*!50003 CREATE*/ /*!50017 DEFINER=\`prod\`@\`%\`*/ /*!50003 TRIGGER t BEFORE INSERT ON t FOR EACH ROW BEGIN ${body} END */;;\r\n`;
    const longCreate = `CREATE TABLE t (${"c int, ".repeat(300)}d int);\n`;
    const input = encode(`${trigger}${longCreate}CREATE DEFINER=a@b PROCEDURE q()`);
    const expected = encode(
      `/*!50003 CREATE*/ /*!50003 TRIGGER t BEFORE INSERT ON t FOR EACH ROW BEGIN ${body} END */;;\r\n${longCreate}CREATE PROCEDURE q()`,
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
    const adjuster = makeMysqlDumpAdjuster();
    expect(adjuster.changed()).toBe(false);
    expect(adjuster.adjustments()).toEqual([]);
    adjuster.push(encode(`${SANDBOX}\n`));
    expect(adjuster.changed()).toBe(true);
    expect(adjuster.adjustments()).toEqual([{ kind: "sandbox-line", count: 1 }]);
    adjuster.push(encode("SET @@SESSION.SQL_LOG_BIN=0;\nCREATE DEFINER=a@b PROCEDURE p()\n"));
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
    }).pipeThrough(adjustDumpStream(makeMysqlDumpAdjuster()));
    expect(new Uint8Array(await new Response(stream).arrayBuffer())).toEqual(
      encode("SELECT 1;\r\nCREATE PROCEDURE p()"),
    );
  });
});
