import { describe, expect, test } from "bun:test";
import type { MysqlFamily } from "@lando/sdk/database-creds";
import { SqlDumpIncompatibleError } from "@lando/sdk/errors";
import type { Stopped } from "../src/mysql-statement-scanner.ts";
import { load } from "./support/load-dump.ts";
import { MARIADB_10_11, MYSQL_8_4 } from "./support/mysql-servers.ts";

/**
 * Checks the invariants written at the top of `mysql-statement-scanner.ts` against generated dumps.
 * Each generated statement comes with the text it must become, worked out from what the generator
 * knows about the session and not from reading the dump, so row data that looks like a statement is
 * caught when it changes. Set LANDO_DUMP_FUZZ_ROUNDS to run more dumps than the unit suite does.
 */
const ROUNDS = Number(process.env.LANDO_DUMP_FUZZ_ROUNDS ?? 700);
const CHUNKS = [1, 7, 65_536] as const;
const TIMEOUT = 5_000 + ROUNDS * 10;

type Target = {
  readonly name: string;
  readonly answer: string | undefined;
  readonly client: MysqlFamily;
  /** Version comments this server runs, ones it does not, and ones only its version could tell. */
  readonly active: ReadonlyArray<string>;
  readonly inactive: ReadonlyArray<string>;
  readonly unclear: ReadonlyArray<string>;
  /** Collations the server lacks and what replaces them; equal when Lando has no list to go by. */
  readonly collations: ReadonlyArray<readonly [from: string, to: string]>;
  /** SQL modes the server lacks and a dump does not need; none when Lando has no server to go by. */
  readonly modes: ReadonlyArray<string>;
  readonly dollarQuotes: boolean;
};
const TARGETS: ReadonlyArray<Target> = [
  {
    name: "MariaDB 10.11",
    answer: MARIADB_10_11,
    client: "mariadb",
    active: ["/*!50003 ", "/*!40101 ", "/*!", "/*M!100616 ", "/*!100100 "],
    inactive: ["/*!80000 ", "/*!50717 ", "/*M!110400 ", "/*!999999 "],
    unclear: [],
    collations: [
      ["utf8mb4_0900_ai_ci", "utf8mb4_uca1400_nopad_ai_ci"],
      ["utf8mb4_es_trad_0900_as_cs", "utf8mb4_uca1400_spanish2_nopad_as_cs"],
    ],
    modes: ["TIME_TRUNCATE_FRACTIONAL"],
    dollarQuotes: false,
  },
  {
    name: "MySQL 8.4",
    answer: MYSQL_8_4,
    client: "mysql",
    active: ["/*!50003 ", "/*!80000 ", "/*!50717 ", "/*!080400 "],
    inactive: ["/*!90000 ", "/*!99999 ", "/*!100100 "],
    unclear: [],
    collations: [
      ["utf8mb4_uca1400_ai_ci", "utf8mb4_0900_ai_ci"],
      ["utf8mb4_uca1400_turkish_nopad_ai_ci", "utf8mb4_tr_0900_ai_ci"],
    ],
    modes: ["NO_AUTO_CREATE_USER", "no_field_options", "IGNORE_BAD_TABLE_OPTIONS"],
    dollarQuotes: true,
  },
  {
    name: "an unknown MySQL server",
    answer: undefined,
    client: "mysql",
    active: ["/*!50003 ", "/*!50503 ", "/*!"],
    inactive: ["/*M!100616 "],
    unclear: ["/*!80000 ", "/*!50717 ", "/*!100100 "],
    collations: [["utf8mb4_0900_ai_ci", "utf8mb4_0900_ai_ci"]],
    modes: [],
    dollarQuotes: true,
  },
  {
    name: "an unknown MariaDB server",
    answer: undefined,
    client: "mariadb",
    active: ["/*!50003 ", "/*!50503 ", "/*!", "/*M!100000 "],
    inactive: ["/*!80000 ", "/*!50717 "],
    unclear: ["/*M!100616 ", "/*!100100 "],
    collations: [["utf8mb4_0900_ai_ci", "utf8mb4_0900_ai_ci"]],
    modes: [],
    dollarQuotes: false,
  },
];

/** A linear congruential generator, so a failing dump can be made again from its round. */
const makeRandom = (seed: number) => {
  let state = seed;
  const below = (limit: number): number => {
    state = (state * 1_103_515_245 + 12_345) % 2 ** 31;
    return Math.floor((state / 2 ** 31) * limit);
  };
  return {
    below,
    chance: (oneIn: number): boolean => below(oneIn) === 0,
    pick: <A>(values: ReadonlyArray<A>): A => values[below(values.length)] ?? expect.unreachable(),
  };
};
type Random = ReturnType<typeof makeRandom>;

const SANDBOX = "/*!999999\\- enable the sandbox mode */ \n";
/** Everything a rule matches or a reader trips over, for places where it is only text. */
const HOSTILE = [
  "CREATE DEFINER=`a`@`%` PROCEDURE p() ",
  "/*!50003 CREATE*/ /*!50017 DEFINER=`a`@`b`*/ /*!50003 TRIGGER t */",
  "CREATE TABLE t (a text COLLATE utf8mb4_0900_ai_ci) COLLATE=utf8mb4_uca1400_ai_ci",
  "SET NAMES gbk",
  "SET NAMES utf8mb4 COLLATE utf8mb4_0900_ai_ci",
  "SET @@SESSION.SQL_LOG_BIN=0",
  "SET @@GLOBAL.GTID_PURGED='x'",
  "SET sql_mode='NO_BACKSLASH_ESCAPES,ANSI_QUOTES'",
  "SET sql_mode='ORACLE,NO_AUTO_CREATE_USER,TIME_TRUNCATE_FRACTIONAL'",
  "\nDELIMITER ;;\n",
  "\nUSE app\n",
  SANDBOX,
  "*/",
  "/*",
  "/*!50003 ",
  "/*M!100616 ",
  "-- ",
  "#",
  ";",
  ";;",
  ";\r\n",
  "$$",
  "$tag$",
  "@m := 1",
  "@",
  "@'",
  "@@sql_mode",
  ":=",
  " sql_mode = ",
  " names ",
  " charset ",
  "CALL p()",
  "EXECUTE s",
  "DELIMITER ",
  "'",
  '"',
  "`",
  "\\",
  "''",
  "\\'",
  "\r\n",
  "\n",
  "x",
  " ",
];
const hostile = (random: Random): string =>
  Array.from({ length: random.below(6) }, () => random.pick(HOSTILE)).join("");

/**
 * Marks text that means nothing to the session: the inside of a literal, quoted name, or comment.
 * The mark is a shift out of the byte range, so it survives whatever is built around the text.
 */
const MARK = 0x1000;
const inert = (text: string): string =>
  [...text].map((character) => String.fromCharCode(character.charCodeAt(0) + MARK)).join("");
const unmarked = (text: string, mask?: string): string =>
  text.replaceAll(
    /[\u1000-\u10ff]/gu,
    (character) => mask ?? String.fromCharCode(character.charCodeAt(0) - MARK),
  );

/** Fragments that open, close, or hide a statement, joined at random. */
const FRAGMENTS = [
  ...HOSTILE,
  "/*!",
  "/*!80000 ",
  "/*M!100000 ",
  "@",
  "@@",
  "$",
  "$a$",
  "|",
  "\\N",
  "DELIMITER ;;\n",
  "DELIMITER ;\n",
  "DELIMITER $$\n",
  "SET NAMES gbk",
  "SET NAMES utf8mb4",
  "BEGIN ",
  " END",
  "CREATE PROCEDURE p() ",
  "--\x01",
  "@'\\m'",
  "\xef\xbb\xbf",
  "SET @m=@@sql_mode",
  "SET sql_mode=@m",
  "SET SQL_MODE=''",
  "SET SQL_MODE='ANSI_QUOTES'",
  "INSERT INTO t VALUES ('a\\'b')",
  "x".repeat(70),
];

type Session = {
  escapes: boolean;
  ansi: boolean;
  delimiter: string;
  /** The user variable that saves the mode, and one whose name only starts or ends like it. */
  readonly variable: string;
  readonly other: string;
  /** What it holds: a mode saved earlier, or something the dump does not show. */
  saved: { readonly escapes: boolean; readonly ansi: boolean } | undefined;
  /** Whether something other than a plain `SET` named it, which Lando then never trusts again. */
  distrusted: boolean;
};
const EDITS = ["collation", "database-name", "definer", "replication", "sql-mode"] as const;
type Edit = (typeof EDITS)[number];
type Part = {
  readonly from: string;
  readonly to: string;
  readonly edit?: Edit;
  /** How many places the edit changes, when that is not one. */
  readonly places?: number;
  /** Whether reading may, or has to, stop at this statement. */
  readonly stops?: "may" | "must";
  /** A line for the client itself, which has no delimiter. */
  readonly line?: boolean;
};
const same = (from: string, stops?: "may" | "must"): Part => ({
  from,
  to: from,
  ...(stops === undefined ? {} : { stops }),
});

/** Bytes of a blob, which `mysqldump` writes as they are without `--hex-blob`. */
const BINARY = ["\0", "\x1a\0\xff", "\xc3\x28", "\x95\xb1\xfe", "\x80'\x80"];

const literal = (random: Random, session: Session): string => {
  const extra = random.chance(4) ? random.pick(BINARY) : "";
  const text = hostile(random) + extra + hostile(random);
  if (!session.escapes) return `'${inert(text.replaceAll("'", "''"))}'`;
  const escaped = text.replaceAll(/\\|'/gu, (character) =>
    character === "'" && random.chance(2) ? "''" : `\\${character}`,
  );
  return `'${inert(escaped)}'`;
};
/** A value in double quotes, or a name when the session says so. */
const doubleQuoted = (random: Random, { escapes, ansi }: Session): string => {
  const text = hostile(random).replaceAll('"', '""');
  // A backslash in an ANSI_QUOTES name reads differently in the client and the server.
  return `"${inert(escapes ? text.replaceAll("\\", ansi ? "" : "\\\\") : text)}"`;
};
const quotedName = (random: Random): string => `\`${inert(hostile(random).replaceAll("`", "``"))}n\``;
const comment = (random: Random): string => {
  const text = hostile(random);
  const line = text.replaceAll(/[\r\n]/gu, " ");
  return random.pick([
    `-- ${inert(line)}\n`,
    `# ${inert(line)}\n`,
    `/* ${inert(text.replaceAll("*/", "* /"))} */`,
  ]);
};
const skipped = (random: Random, target: Target): string => {
  const open = random.pick(target.inactive);
  // To MySQL `/*M!` opens an ordinary comment, which the first `*/` ends.
  const nested = open.startsWith("/*M!") && target.client === "mysql" ? [] : ["/* note */ SET NAMES gbk"];
  const inside = [
    "SET sql_mode='NO_BACKSLASH_ESCAPES'",
    "CREATE DEFINER=`a`@`b`",
    "COLLATE=utf8mb4_0900_ai_ci",
    "SESSION",
    ...nested,
  ];
  return `${open}${random.pick(inside)} */`;
};
/** What can stand between two words without changing what the server runs. */
const gap = (random: Random, target: Target): string =>
  random.pick([" ", " ", " ", "\r\n", ` ${comment(random)} `, ` ${skipped(random, target)} `]);

const ACCOUNTS = ["`a`@`%`", "'o''ne'@'%'", "app@10.0.%", "CURRENT_USER", "CURRENT_USER()", "`x``y`@`b`"];

/** Puts a statement in a version comment the server runs, unless one stands inside it already. */
const wrapped = (random: Random, target: Target, part: Part): Part => {
  if (random.chance(2) || /\/\*M?!/u.test(part.from)) return part;
  const open = random.pick(target.active);
  return { ...part, from: `${open}${part.from} */`, to: `${open}${part.to} */` };
};

const insert = (random: Random, target: Target, session: Session): Part => {
  const values = Array.from({ length: 1 + random.below(4) }, () =>
    random.pick([
      () => literal(random, session),
      () => literal(random, session),
      () => doubleQuoted(random, session),
      () => quotedName(random),
      () => "\\N",
      () => "4--'1'",
      () => `@${session.other}`,
      () => `@\`${session.other}\``,
      () => "/*!50705 0x0001, */ 2",
      () => comment(random),
    ])(),
  );
  const text = `INSERT INTO ${quotedName(random)} VALUES (${values.join(gap(random, target))})`;
  // A row goes through unread, and a quote in a version comment would mean nothing to a server that skips
  // it. Letters and digits read the same either way, unless the delimiter could stand in the comment.
  const judged = session.delimiter === "//" ? text : text.replaceAll(/\/\*M?![\w ,]*\*\//gu, "");
  const versioned = (target.client === "mysql" ? /\/\*!/u : /\/\*M?!/u).test(judged);
  return versioned ? same(text, "must") : wrapped(random, target, same(text));
};

const table = (random: Random, target: Target, session: Session): Part => {
  const [old, replacement] = random.pick(target.collations);
  const note = literal(random, session);
  const between = gap(random, target);
  const create = (collation: string) =>
    `CREATE TABLE t (a text COLLATE ${collation} COMMENT ${note}, KEY k (a))${between}COLLATE='${collation}' COMMENT=${note}`;
  const edit = old === replacement ? {} : { edit: "collation" as const };
  if (random.chance(2)) {
    const alter = random.pick([
      (collation: string) =>
        `CREATE DATABASE IF NOT EXISTS d DEFAULT CHARACTER SET utf8mb4 COLLATE ${collation}`,
      (collation: string) => `ALTER DATABASE d${between}COLLATE = ${collation}`,
      (collation: string) =>
        `ALTER TABLE t COMMENT=${note}, CONVERT TO CHARACTER SET utf8mb4 COLLATE ${collation}`,
      (collation: string) => `ALTER TABLE t MODIFY a text COLLATE ${collation} COMMENT ${note}`,
    ]);
    return wrapped(random, target, { from: alter(old), to: alter(replacement), ...edit });
  }
  return wrapped(random, target, { from: create(old), to: create(replacement), ...edit, places: 2 });
};

/** Parts of a routine's body with semicolons, `END`, or words that open a block elsewhere. */
const BLOCKS = [
  "SELECT 1",
  "IF (1) AND IF(1, 2, 3) THEN SELECT 1; ELSEIF 1 THEN BEGIN SELECT 2; END; END IF",
  "a: LOOP LEAVE a; END LOOP a",
  "WHILE 0 DO SELECT REPEAT('a', 3); END WHILE",
  "REPEAT SELECT 1; UNTIL 1 END REPEAT",
  "CASE 1 WHEN 1 THEN SELECT CASE WHEN 1 THEN 2 END; END CASE",
  "DROP TEMPORARY TABLE IF EXISTS t",
  "FOR i IN 1..3 DO SELECT i; END FOR",
  "SELECT a.end, `end`, end FROM a",
  "DECLARE EXIT HANDLER FOR SQLEXCEPTION BEGIN ROLLBACK; END",
  "SET a = CAST(b AS CHAR CHARSET utf8mb4)",
];

/** What a routine cannot hold after a semicolon, where a statement of its own could hide. */
const calm = (text: string): string =>
  text.replaceAll(/[\u1000-\u10ff]+/gu, (inside) =>
    inert(unmarked(inside).replaceAll(/sql_mode|character_set_client|names|charset/giu, "x")),
  );
const HIDEABLE = [
  "SET sql_mode='ANSI'",
  "SET NAMES gbk",
  "SET @x = 1, NAMES gbk",
  "SET CHARACTER SET latin1",
  "SET `sql_mode`='ANSI'",
  "SELECT 'SET sql_mode=1'",
  "SET character_set_client=gbk",
];

const object = (random: Random, target: Target, session: Session): Part => {
  const [old, replacement] = random.pick(target.collations);
  const value = () => random.pick([literal, doubleQuoted])(random, session);
  const locate = `concat(${value()},LOCATE(${value()}, ${quotedName(random)}))`;
  // A body runs later, so nothing in it changes; its semicolons need another delimiter.
  const kind =
    session.delimiter === ";"
      ? random.pick([
          `VIEW v AS SELECT ${locate} COLLATE utf8mb4_0900_ai_ci`,
          `TRIGGER t BEFORE INSERT ON a FOR EACH ROW SET NEW.b = ${locate}`,
        ])
      : `PROCEDURE p() BEGIN SELECT 1 COLLATE ${old}; ${comment(random)} SELECT ${calm(locate)}; CREATE TABLE b (a int) COLLATE=${old}; SET @@SESSION.SQL_LOG_BIN=0; ${random.pick(BLOCKS)}; END${random.pick(["", " p", session.delimiter.includes(";") ? "" : " ;"])}`;
  if (session.delimiter !== ";" && random.chance(4))
    return same(
      `CREATE DEFINER=a@b PROCEDURE p() BEGIN SELECT 1; ${random.pick(BLOCKS)}; ${random.pick(HIDEABLE)}; END`,
      "must",
    );
  if (random.chance(4)) {
    const between = gap(random, target);
    const note = literal(random, session);
    const head = (collation: string) =>
      `FUNCTION f(a varchar(9) CHARSET utf8mb4 COLLATE ${collation}, b enum('x)', ',') COLLATE ${collation})${between}RETURNS varchar(9) CHARSET utf8mb4 COLLATE ${collation} COMMENT ${note} RETURN 'a' COLLATE ${old}`;
    const edit = old === replacement ? {} : { edit: "collation" as const, places: 3 };
    return wrapped(random, target, {
      from: `CREATE ${head(old)}`,
      to: `CREATE ${head(replacement)}`,
      ...edit,
    });
  }
  const clause = `DEFINER=${random.pick(ACCOUNTS)}`;
  const open = random.pick(target.active);
  const closed = random.pick(target.inactive);
  const edit = "definer";
  // `*//*!` holds the delimiter `//`.
  const tight = session.delimiter === "//" ? " " : "";
  return random.pick<Part>([
    { from: `CREATE ${clause} ${kind}`, to: `CREATE ${kind}`, edit },
    {
      from: `${open}CREATE */ ${open}${clause} */ ${open}${kind} */`,
      to: `${open}CREATE */ ${open}${kind} */`,
      edit,
    },
    {
      from: `${open}CREATE ALGORITHM=MERGE */\r\n${open}${clause} SQL SECURITY DEFINER */\n${open}VIEW v AS SELECT ${locate} */`,
      to: `${open}CREATE ALGORITHM=MERGE */\r\n${open}SQL SECURITY DEFINER */\n${open}VIEW v AS SELECT ${locate} */`,
      edit,
    },
    {
      from: `${open}CREATE*/${tight}${open}${clause}*/${tight}${open}${kind}*/`,
      to: `${open}CREATE*/${tight}${open}${kind}*/`,
      edit,
    },
    { from: `CREATE${open}${clause}*/${kind}`, to: `CREATE ${kind}`, edit },
    { from: `CREATE${open}${clause}*/\n${kind}`, to: `CREATE\n${kind}`, edit },
    // Taking the clause out would take the comment with it.
    same(`CREATE DEFINER=${comment(random)}a@b ${kind}`),
    // The server creates nothing here.
    same(`${closed}CREATE */ ${closed}${clause} */ ${closed}VIEW v */`),
  ]);
};

const mode = (random: Random, target: Target, session: Session): Part => {
  session.escapes = random.chance(2);
  session.ansi = random.chance(3);
  if (session.escapes && !session.ansi && random.chance(4)) return same("SET sql_mode=0");
  const value = ["STRICT_TRANS_TABLES"];
  if (!session.escapes) value.push("NO_BACKSLASH_ESCAPES");
  if (session.ansi) value.push("ANSI_QUOTES");
  const set = random.pick([
    "SET @@SESSION.SQL_LOG_BIN=0, SESSION sql_mode=",
    "SET sql_mode=",
    "SET SESSION SQL_MODE = ",
    "SET @@session.sql_mode := ",
  ]);
  const closed = random.pick(target.inactive);
  // Text for another server decides what kind of statement this looks like, not what it is.
  const before = random.pick(["", "", `${closed}SESSION */ `, `${closed}CREATE */ ${closed}DEFINER=a@b */ `]);
  const lacked = target.modes.filter(() => random.chance(2));
  // They stand first, last, or between the names that stay.
  const at = random.below(value.length + 1);
  const from = [...value.slice(0, at), ...lacked, ...value.slice(at)];
  const text = (names: ReadonlyArray<string>) => `${before}${set}'${names.join(",")}'`;
  return {
    from: text(from),
    to: text(value),
    ...(lacked.length === 0 ? {} : { edit: "sql-mode" as const, places: lacked.length }),
  };
};

/** A statement whose meaning depends on a version nobody knows, or the plain statement in it. */
const unclear = (random: Random, target: Target, session: Session): Part => {
  if (target.unclear.length === 0) return same("DROP TABLE IF EXISTS t");
  const open = random.pick(target.unclear);
  return random.pick<Part>([
    same(`${open}SET sql_mode='NO_BACKSLASH_ESCAPES' */`, "must"),
    same(`${open}CREATE */ ${open}DEFINER=a@b */ SET sql_mode='NO_BACKSLASH_ESCAPES'`, "must"),
    same(`SET ${open}@x='a', */ sql_mode='ANSI_QUOTES'`, "must"),
    same(`${open}CREATE */ ${open}DEFINER=a@b */ ${open}VIEW v AS SELECT 1 */`, "may"),
    same(`CREATE ${open}DEFINER=a@b */ VIEW v AS SELECT 1`),
    same(`${open}SET @@SESSION.SQL_LOG_BIN=0 */`, "may"),
    // It says what it sets, and the rest is text.
    same(`${open}SET @other=${literal(random, session)} */`),
    {
      from: `CREATE DEFINER=a@b VIEW v AS SELECT ${open}1, */ 2`,
      to: `CREATE VIEW v AS SELECT ${open}1, */ 2`,
      edit: "definer",
    },
  ]);
};

/** Saves the SQL mode, changes the saved value out of sight, or brings it back. */
const savedMode = (random: Random, target: Target, session: Session): Part => {
  const { saved, variable, other } = session;
  switch (random.below(4)) {
    case 0:
    case 1:
      session.saved = { escapes: session.escapes, ansi: session.ansi };
      return wrapped(random, target, same(`SET @${variable.toUpperCase()}=@@sql_mode`));
    case 2:
      if (random.chance(2))
        return same(
          random.pick([
            `SET @other=${literal(random, session)}`,
            `SELECT 1 INTO @${other}`,
            `SET @${other}=1`,
          ]),
        );
      session.saved = undefined;
      session.distrusted = true;
      return same(
        random.pick([
          `CREATE TABLE u${random.pick(["", " COLLATE=utf8mb4_bin"])} AS SELECT (@${variable}:='ANSI') AS a`,
          "SELECT 'ANSI' INTO @'\\m'",
          `INSERT INTO t SELECT @${variable} := 'NO_BACKSLASH_ESCAPES'`,
          `SELECT 'ANSI' INTO @\`${variable}\``,
          `SET @x = (@${variable} := 'ANSI')`,
        ]),
      );
    default: {
      const restore = random.pick([
        `SET sql_mode = @${variable}`,
        `SET SQL_MODE=IFNULL(@\`${variable.toUpperCase()}\`, '')`,
        `SET sql_mode=IFNULL( @${variable} ,'ANSI')`,
      ]);
      if (saved === undefined) return same(restore, "must");
      session.escapes = saved.escapes;
      session.ansi = saved.ansi;
      return wrapped(random, target, same(restore, session.distrusted ? "must" : undefined));
    }
  }
};

/** MariaDB's settings for one statement, which can be any statement. */
const governed = (random: Random, session: Session): Part => {
  const text = literal(random, session);
  const settings = random.pick(["max_statement_time=10", `a = (SELECT ${text} FOR UPDATE), b='x'`]);
  const inner = random.pick([`SELECT ${text}`, "SET SESSION sql_mode='NO_BACKSLASH_ESCAPES'", "CALL p()"]);
  return same(`SET STATEMENT ${settings} FOR ${inner}`, "must");
};

/** What the client sends as one statement and the server runs as several. */
const several = (random: Random, session: Session): Part => {
  if (session.delimiter === ";") return same("DROP TABLE IF EXISTS t");
  // `;;;` would leave the client with a semicolon that hides a command after it.
  const last = session.delimiter.includes(";") ? "" : random.pick(["", " ;", ";\n"]);
  if (random.chance(2)) {
    // What goes through unread has no body, so each semicolon ends a statement.
    const first = random.pick([
      `INSERT INTO t VALUES (${literal(random, session)})`,
      "DROP TABLE IF EXISTS t",
    ]);
    const note = comment(random);
    switch (random.below(3)) {
      case 0:
        return same(`${first}${last}`);
      case 1:
        return {
          from: `${first};\n${note}CREATE DEFINER=a@b VIEW v AS SELECT 1${last}`,
          to: `${first};\n${note}CREATE VIEW v AS SELECT 1${last}`,
          edit: "definer",
        };
      default:
        session.escapes = false;
        session.ansi = false;
        return same(`${first}; SET sql_mode='NO_BACKSLASH_ESCAPES'${last}`);
    }
  }
  const first = random.pick([
    "SET @@SESSION.SQL_LOG_BIN=0",
    "SET NAMES utf8mb4",
    "CREATE DEFINER=a@b VIEW v AS SELECT 1",
    "CREATE PROCEDURE p() BEGIN SELECT 1; END",
    "ALTER DATABASE `src` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin",
    "CREATE TABLE begin (a int)",
    "CREATE VIEW v AS SELECT 'x' package, 1 AS begin",
  ]);
  const second = random.pick([
    "SET sql_mode='NO_BACKSLASH_ESCAPES'",
    "INSERT INTO t VALUES (99)",
    // After a stored program this looks like the end of its body, and it changes nothing.
    first.includes("PROCEDURE") ? "EXECUTE s" : "SELECT CASE WHEN 1 THEN 2 END",
  ]);
  return same(`${first}; ${second}${last}`, "must");
};

/** What the client and the server, or two servers, read in different ways. */
const disputed = (random: Random, session: Session): Part =>
  same(
    random.pick([
      `SET sql_mode='' --${random.pick(["\x01", "\x08", "\x1f", "\x7f"])} , sql_mode='ANSI'`,
      `INSERT INTO t VALUES (1 --\0${literal(random, session)}\n)`,
      "SET @'\\m'='ANSI'",
      "SET @`m\xe9`='ANSI'",
      "SET @m\xe9='ANSI'",
      'SET @"a b"=1',
      "SET [sql_mode]='ANSI'",
    ]),
    "must",
  );

/** The statement dump tools write around a trigger or routine. */
const alterDatabase = (random: Random, target: Target): Part => {
  const text = (name: string) => `ALTER DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`;
  if (random.chance(3) || target.answer === undefined)
    return wrapped(random, target, same(text(target.answer === undefined ? "`src`" : "`app`")));
  const name = `\`${inert(hostile(random).replaceAll("`", "``"))}n\``;
  return wrapped(random, target, { from: text(name), to: text(""), edit: "database-name" });
};

/** One statement, without its delimiter, and what it has to become. Updates `session` as it does. */
const statement = (random: Random, target: Target, session: Session): Part => {
  const kind = random.below(38);
  if (kind === 32) return governed(random, session);
  if (kind === 33) return several(random, session);
  if (kind === 34) return disputed(random, session);
  if (kind > 34) return alterDatabase(random, target);
  switch (kind >> 1) {
    case 0:
    case 1:
    case 2:
    case 3:
      return insert(random, target, session);
    case 4:
    case 5:
      return table(random, target, session);
    case 6:
    case 7:
      return object(random, target, session);
    case 8:
      return mode(random, target, session);
    case 9:
      return {
        from: random.pick([
          "SET @@SESSION.SQL_LOG_BIN= 0",
          "SET @@SESSION.SQL_LOG_BIN=OFF",
          `SET @@GLOBAL.GTID_PURGED=/*!80000 '+'*/ ${literal(random, session)}`,
        ]),
        to: "",
        edit: "replication",
      };
    case 10:
      session.delimiter = random.chance(3)
        ? "|".repeat(1 + random.below(18))
        : random.pick([";", ";;", "//", "$$"]);
      // The clients keep 15 bytes of a longer one.
      return {
        ...same(`DELIMITER ${session.delimiter}\n`, session.delimiter.length > 15 ? "must" : undefined),
        line: true,
      };
    case 11:
      return wrapped(random, target, same(`SET NAMES ${random.pick(["utf8mb4", "latin1", "binary"])}`));
    case 12:
      return random.chance(2)
        ? same(skipped(random, target))
        : target.dollarQuotes && session.delimiter !== "$$"
          ? same(`INSERT INTO t VALUES ($q$${hostile(random)}$q$)`, "must")
          : same("SELECT a$b$c, @@version");
    case 13:
      return savedMode(random, target, session);
    case 14:
      return unclear(random, target, session);
    default:
      if (!random.chance(5))
        return same(
          random.pick([
            "DROP TABLE IF EXISTS t",
            "SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED",
            "SET TRANSACTION READ ONLY",
            `EXECUTE s USING @${session.other}`,
          ]),
        );
      return same(
        random.pick([
          "SET sql_mode=CONCAT('','')",
          "SET sql_mode=@unknown",
          "SET @m='ANSI', sql_mode=@m",
          "SET NAMES swe7",
          "SET NAMES gbk",
          "CALL p()",
          "IF 1 THEN SELECT 1",
          "EXECUTE IMMEDIATE 'SET sql_mode=1'",
          "PREPARE s FROM 'SET sql_mode=1'",
          "PREPARE s FROM @unknown",
        ]),
        "must",
      );
  }
};

/** One statement in the dump: where it starts, and the output up to there if nothing stopped before. */
type Placed = { readonly part: Part; readonly start: number; readonly before: string };

/** The same server with other SQL modes to start in, when it said which. */
const startingWith = (random: Random, target: Target): Target & { readonly starts: string } => {
  const starts =
    target.answer === undefined
      ? ""
      : random.pick(["", "", "ANSI_QUOTES", "NO_BACKSLASH_ESCAPES", "ANSI,NO_BACKSLASH_ESCAPES"]);
  const answer = target.answer?.replace(/^(server\t[^\t]*\t)([^\t]*)/u, `$1$2,${starts}`);
  return { ...target, answer, starts };
};

const generate = (random: Random, target: Target & { readonly starts: string }) => {
  const session: Session = {
    escapes: !target.starts.includes("NO_BACKSLASH_ESCAPES"),
    ansi: target.starts.includes("ANSI"),
    delimiter: ";",
    ...random.pick([
      { variable: "m", other: "m.s" },
      { variable: "m.s", other: "m" },
    ]),
    saved: undefined,
    distrusted: false,
  };
  const placed: Placed[] = [];
  let input = "";
  let output = "";
  const add = (from: string, to = from): void => {
    input += from;
    output += to;
  };
  if (random.chance(4)) add(SANDBOX, "");
  // A saved mode means something only when little happens between saving it and using it.
  const saving = random.chance(4);
  /** Whether the client holds blanks or a block comment that would hide a line meant for itself. */
  let pending = false;
  for (let count = 2 + random.below(9); count > 0; count -= 1) {
    if (random.chance(3)) {
      const note = comment(random);
      add(`\n${note}`);
      pending ||= note.startsWith("/*");
    }
    const { delimiter } = session;
    const part = (saving && random.chance(2) ? savedMode : statement)(random, target, session);
    if (part.line === true) add("\n");
    placed.push({ part, start: input.length, before: output });
    if (part.line === true && part.stops === undefined && pending) add("", `${delimiter}\n`);
    const end = part.line === true ? "" : `${delimiter === "//" ? " " : ""}${delimiter}`;
    // The blanks before the delimiter belong to the statement.
    add(part.from + end, part.edit === "replication" ? end.trim() : part.to + end);
    const after = random.pick(["\n", "\r\n", " \n", ""]);
    add(after);
    pending = part.line === true && after === " \n";
  }
  add("\n-- end\nSELECT 1\n");
  return { input: unmarked(input), masked: unmarked(input, "x"), output: unmarked(output), placed };
};

const buffer = (text: string) => Buffer.from(text, "latin1");
const read = (dump: string, { answer, client }: Target, chunks?: number) => {
  const { bytes, adjustments, stopped } = load(buffer(dump), answer, chunks, client);
  return { output: bytes.toString("latin1"), adjustments, stopped };
};
type Read = ReturnType<typeof read>;
/** The same for a dump that can name a collation nothing replaces, or a SQL mode it depends on, which fails the import. */
const readLoose = (dump: string, target: Target, chunks?: number): Read | { readonly missing: string } => {
  try {
    return read(dump, target, chunks);
  } catch (error) {
    if (error instanceof SqlDumpIncompatibleError) return { missing: error.message };
    throw error;
  }
};

const expectSameInChunks = (dump: string, target: Target, sizes: ReadonlyArray<number> = CHUNKS): Read => {
  const whole = read(dump, target);
  for (const size of sizes)
    expect({ size, dump, ...read(dump, target, size) }).toEqual({ size, dump, ...whole });
  return whole;
};
const expectVerbatimAfterStop = (dump: string, { output, stopped }: Read): void => {
  if (stopped === undefined) return;
  const rest = dump.slice(stopped.byte - 1);
  expect({ dump, rest: output.slice(output.length - rest.length) }).toEqual({ dump, rest });
};

describe.each(TARGETS)("a generated dump for $name", (base) => {
  const target = { ...base, starts: "" };

  test(
    "changes exactly the statements it should, in any chunks",
    () => {
      const edits = { collation: 0, "database-name": 0, definer: 0, replication: 0, "sql-mode": 0 };
      let completed = 0;
      for (let round = 0; round < ROUNDS; round += 1) {
        const random = makeRandom(round * 7919 + 1);
        const target = startingWith(random, base);
        const { input, masked, output, placed } = generate(random, target);
        const result = expectSameInChunks(input, target);
        const { stopped } = result;
        expect({ input, ...read(masked, target), output: "" }).toEqual({ input, ...result, output: "" });
        const at = placed.findIndex(({ start }) => start + 1 === stopped?.byte);
        const last = placed[at];
        // Stops only where the generator put something that cannot be judged, and at the first of those.
        const required = placed.findIndex(({ part }) => part.stops === "must");
        expect({ input, stopped, may: last?.part.stops !== undefined }).toEqual({
          input,
          stopped: stopped === undefined ? undefined : expect.anything(),
          may: stopped !== undefined,
        });
        if (required !== -1)
          expect({ input, late: at === -1 || at > required }).toEqual({ input, late: false });
        expect({ input, output: result.output }).toEqual({
          input,
          output: last === undefined ? output : unmarked(last.before) + input.slice(last.start),
        });
        const seen = last === undefined ? placed : placed.slice(0, at);
        const count = (edit: Edit) => seen.filter(({ part }) => part.edit === edit).length;
        const places = (edit: Edit) =>
          seen.reduce((sum, { part }) => sum + (part.edit === edit ? (part.places ?? 1) : 0), 0);
        const total = (kind: string) =>
          result.adjustments.reduce((sum, entry) => sum + (entry.kind === kind ? entry.count : 0), 0);
        expect({ input, totals: EDITS.map(total) }).toEqual({ input, totals: EDITS.map(places) });
        for (const edit of EDITS) edits[edit] += count(edit);
        if (stopped === undefined) completed += 1;
      }
      // The generator is worth nothing if most dumps stop early or change nothing.
      expect(completed).toBeGreaterThan(ROUNDS / 6);
      expect(edits.definer).toBeGreaterThan(ROUNDS / 6);
      expect(edits.replication).toBeGreaterThan(ROUNDS / 8);
      if (target.answer !== undefined) {
        expect(edits.collation).toBeGreaterThan(ROUNDS / 6);
        expect(edits["sql-mode"]).toBeGreaterThan(ROUNDS / 20);
        expect(edits["database-name"]).toBeGreaterThan(ROUNDS / 20);
      }
    },
    TIMEOUT,
  );

  test(
    "a dump cut anywhere, or made of loose fragments, reads the same in any chunks",
    () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const random = makeRandom(round * 104_729 + 3);
        const target = startingWith(random, base);
        const { input } = generate(random, target);
        const pieces = Array.from(
          { length: random.below(25) },
          () => random.pick(FRAGMENTS) + random.pick(["", "", ";\n"]),
        );
        for (const dump of [input.slice(0, random.below(input.length)), pieces.join("")]) {
          const whole = readLoose(dump, target);
          for (const size of CHUNKS)
            expect({ size, dump, result: readLoose(dump, target, size) }).toEqual({
              size,
              dump,
              result: whole,
            });
          if ("output" in whole) expectVerbatimAfterStop(dump, whole);
        }
      }
    },
    TIMEOUT,
  );

  const [old] = target.collations[0] ?? expect.unreachable();
  const editable = [
    ["a replication statement", "SET @@GLOBAL.GTID_PURGED="],
    ["a definer", "CREATE DEFINER=`a`@`b` VIEW v AS SELECT "],
    ["a collation", `CREATE TABLE t (a text COLLATE ${old}) COMMENT=`],
  ] as const;

  test.each(editable)("%s in a statement that never ends stays whole", (_label, head) => {
    for (const open of ["'a;\n", "'it''s", "'\\'", '"x', "`y", "1 /* a", "1 /*!50003 b"]) {
      const dump = `SELECT 1;\n${head}${open}`;
      expect({ dump, output: expectSameInChunks(dump, target).output }).toEqual({ dump, output: dump });
    }
  });

  test.each(editable)("%s in a statement at the length limit changes whole or not at all", (_label, head) => {
    const limit = 4 * 1024 * 1024;
    const sizes = [65_536, limit - 1];
    const statement = (length: number, end = "'") =>
      `${head}'${"x".repeat(length - head.length - 1 - end.length)}${end}`;
    const end = ";\nSET @@SESSION.SQL_LOG_BIN=0;\nSELECT 2;\n";
    const check = (dump: string, isWhole: boolean) => {
      const whole = read(dump, target);
      for (const size of sizes) {
        const { output, ...rest } = read(dump, target, size);
        expect(rest).toEqual({ adjustments: whole.adjustments, stopped: whole.stopped });
        expect(output === whole.output).toBe(true);
      }
      expect(whole.output.startsWith(dump.slice(0, limit))).toBe(isWhole);
      return whole;
    };
    const edits = head.startsWith("CREATE TABLE") && target.answer === undefined ? 0 : 1;
    const held = check(statement(limit) + end, edits === 0);
    expect(held.adjustments.reduce((sum, { count }) => sum + count, 0)).toBe(edits + 1);
    const isSet = head.startsWith("SET");
    const tooLarge: Stopped | undefined = isSet ? { reason: "statement-too-large", byte: 1 } : undefined;
    const dollar: Stopped | undefined =
      target.dollarQuotes && !isSet ? { reason: "dollar-quote", byte: 1 } : tooLarge;
    for (const [long, expected] of [
      [statement(limit + 1) + end, tooLarge],
      [`${statement(limit + 1)} $$ it's $$ ' ${end}`, dollar],
      [statement(limit + 1, ""), tooLarge],
      [statement(limit + 100_000, ""), tooLarge],
      [statement(limit - 1) + "\r\n".repeat(40) + end, tooLarge],
    ] as const) {
      const { output, stopped } = check(long, true);
      expect(stopped).toEqual(expected);
      // The statement after it is dropped only while reading goes on.
      const after = expected === undefined ? long.replace("SET @@SESSION.SQL_LOG_BIN=0;\n", ";\n") : long;
      expect(output === after).toBe(true);
    }
  });
});
