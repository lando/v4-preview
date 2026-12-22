import type { MysqlFamily } from "@lando/sdk/database-creds";
import { type MysqlServer, canonicalCharset } from "./mysql-collations.ts";
import { SQL_MODE_LIST } from "./mysql-sql-modes.ts";

/** One token of a statement the server runs, at its byte offsets in that statement. */
export type SqlToken = {
  readonly kind: "word" | "quoted" | "symbol";
  /** Lower case for a word; the text between the quotes for a quoted token. */
  readonly text: string;
  /** What a quoted token stands between. */
  readonly quote?: string;
  readonly start: number;
  readonly end: number;
};

const TOKEN =
  /([ \t\r\n\f\v]+|--(?=[\0-\x20\x7f]|$)[^\n]*|#[^\n]*)|(\/\*(?:!(\d{5,6})?|M!(\d{5,6})?)?)|(\*\/)|([A-Za-z0-9_$\x80-\xff]+)|(['"`])|([\s\S])/gy;

/** What the server reads as one name right after an `@`: a user variable's, or the host of an account. */
const AFTER_AT = /[A-Za-z0-9_$.\x80-\xff]+/y;

/** Where MySQL 5.7 starts numbering syntax of its own, which MariaDB leaves alone. */
const MYSQL_ONLY_VERSION = 50_700;
/** Every MariaDB release a service can run is at least this. */
const OLDEST_MARIADB = 100_000;

/** Who reads a statement: the server when it described itself, and otherwise the client's family. */
export type SqlReader = { readonly client: MysqlFamily; readonly server: MysqlServer | undefined };

/**
 * Whether the server runs the SQL inside a version comment that opens with `digits`, or `undefined`
 * when that depends on a version Lando does not know.
 */
const runsVersionComment = (
  { client, server }: SqlReader,
  mariadbOnly: boolean,
  digits: string | undefined,
): boolean | undefined => {
  const dialect = server?.dialect ?? client;
  if (digits === undefined) return true;
  const required = Number(digits);
  // Every MySQL and MariaDB release Lando offers or accepts is newer than this.
  if (!mariadbOnly && required < MYSQL_ONLY_VERSION) return true;
  if (dialect === "mariadb" && !mariadbOnly && required <= 99_999) return false;
  if (server === undefined) return mariadbOnly && required <= OLDEST_MARIADB ? true : undefined;
  // MySQL reads a sixth digit only since 8.4.
  if (dialect === "mysql" && digits.length === 6 && server.version < 80_400) return undefined;
  return required <= server.version;
};

/** Index just past a version comment the server skips, or `undefined` when nesting makes it unclear. */
const afterSkippedComment = (text: string, from: number): number | undefined => {
  const close = text.indexOf("*/", from);
  const nested = text.indexOf("/*", from);
  if (close === -1) return undefined;
  if (nested === -1 || nested > close) return close + 2;
  // One ordinary comment may stand inside; the first `*/` ends that one.
  if (/^\/\*M?!/u.test(text.slice(nested, nested + 4))) return undefined;
  return afterSkippedComment(text, close + 2);
};

export type StatementTokens = {
  readonly tokens: ReadonlyArray<SqlToken>;
  /** How many leading tokens the server certainly runs, in this order, with nothing before them. */
  readonly certain: number;
};

/**
 * Splits one statement, given with one character per byte, into the tokens the server runs. Comments
 * and version comments meant for other servers are left out. Tokens stop being certain at a version
 * comment that cannot be judged. Returns `undefined` when a quote or comment never closes, or when the
 * server could read a dollar quote, unless `head` says that the text is only the start of a statement.
 * This is the one place that decides what the server runs.
 */
export const tokenizeStatement = (
  text: string,
  options: {
    readonly reader: SqlReader;
    readonly backslashEscapes: boolean;
    readonly dollarQuotes: boolean;
    readonly head: boolean;
  },
): StatementTokens | undefined => {
  const { client, server } = options.reader;
  const tokens: SqlToken[] = [];
  let certain: number | undefined;
  let inVersionComment = false;
  const unclear = (): void => {
    certain ??= tokens.length;
  };
  const done = (): StatementTokens => ({ tokens, certain: certain ?? tokens.length });
  const cutShort = (): StatementTokens | undefined => (options.head ? done() : undefined);
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < text.length) {
    const start = TOKEN.lastIndex;
    const match = TOKEN.exec(text);
    if (match === null) return undefined;
    const [, blank, comment, digits, mariadbDigits, closer, word, quote] = match;
    if (blank !== undefined) continue;
    if (closer !== undefined) {
      if (!inVersionComment) unclear();
      inVersionComment = false;
      continue;
    }
    if (comment !== undefined) {
      const body = TOKEN.lastIndex;
      const mariadbOnly = comment.startsWith("/*M!");
      // MySQL reads `/*M!` as any other comment, which ends at the first `*/`.
      if (!comment.includes("!") || (mariadbOnly && (server?.dialect ?? client) === "mysql")) {
        const close = text.indexOf("*/", body);
        if (close === -1) return cutShort();
        TOKEN.lastIndex = close + 2;
        continue;
      }
      if (inVersionComment) unclear();
      let required = digits ?? mariadbDigits;
      if (server?.dialect === "mysql" && server.version >= 80_400) {
        // MySQL takes a sixth digit for part of the version only when a blank follows it.
        if (required?.length === 6 && !/\s/u.test(text[body] ?? "")) {
          required = required.slice(0, 5);
          TOKEN.lastIndex = body - 1;
        }
      }
      const runs = runsVersionComment(options.reader, mariadbOnly, required);
      if (runs === undefined) unclear();
      if (runs === false) {
        const after = afterSkippedComment(text, body);
        if (after === undefined) {
          unclear();
          return cutShort();
        }
        TOKEN.lastIndex = after;
      } else inVersionComment = true;
      continue;
    }
    if (word !== undefined) {
      if (options.dollarQuotes && /^\d*\$[^$]*\$/u.test(word)) return cutShort();
      tokens.push({ kind: "word", text: word.toLowerCase(), start, end: TOKEN.lastIndex });
      continue;
    }
    if (quote === undefined) {
      const before = tokens.at(-1);
      tokens.push({ kind: "symbol", text: match[0], start, end: TOKEN.lastIndex });
      if (match[0] !== "@" || (isSymbol(before, "@") && before?.end === start)) continue;
      AFTER_AT.lastIndex = start + 1;
      const [name] = AFTER_AT.exec(text) ?? [];
      if (name === undefined) continue;
      TOKEN.lastIndex = AFTER_AT.lastIndex;
      tokens.push({ kind: "word", text: name.toLowerCase(), start: start + 1, end: TOKEN.lastIndex });
      continue;
    }
    let close = start + 1;
    while (true) {
      if (close >= text.length) return cutShort();
      const character = text[close];
      if (character === "\\" && quote !== "`" && options.backslashEscapes) close += 2;
      else if (character !== quote) close += 1;
      else if (text[close + 1] === quote) close += 2;
      else break;
    }
    tokens.push({ kind: "quoted", text: text.slice(start + 1, close), quote, start, end: close + 1 });
    TOKEN.lastIndex = close + 1;
  }
  return inVersionComment ? cutShort() : done();
};

export const isWord = (token: SqlToken | undefined, ...words: ReadonlyArray<string>): boolean =>
  token?.kind === "word" && words.includes(token.text);
/** Whether quotes make this token a name; the other quoted tokens are strings. */
const isQuotedName = ({ quote }: SqlToken, ansiQuotes: boolean): boolean =>
  quote === "`" || (quote === '"' && ansiQuotes);
export const isSymbol = (token: SqlToken | undefined, symbol: string): boolean =>
  token?.kind === "symbol" && token.text === symbol;

/** The value of an option written `NAME value` or `NAME = value`. */
const optionValue = (tokens: ReadonlyArray<SqlToken>, index: number): SqlToken | undefined => {
  const value = isSymbol(tokens[index], "=") ? tokens[index + 1] : tokens[index];
  return value?.kind === "symbol" ? undefined : value;
};

/** A place where a statement names a collation for the server to use. */
export type CollationSlot = {
  readonly kind: "collation";
  /** Lower-case collation name. */
  readonly name: string;
  /** The character set the statement gives beside it, as in `canonicalCharset`. */
  readonly charset: string | undefined;
  readonly start: number;
  readonly end: number;
};

/** A place where a statement sets the session's SQL mode to a list of names. */
export type SqlModeSlot = {
  readonly kind: "sql-mode";
  /** The list, without the quotes that `start` and `end` include. */
  readonly value: string;
  /** The quote it stands in, or could stand in when it is a bare word. */
  readonly quote: string;
  readonly start: number;
  readonly end: number;
};
/** The database an `ALTER DATABASE` names the way the dump tools write it. */
export type DatabaseNameSlot = {
  readonly kind: "database-name";
  readonly name: string;
  readonly start: number;
  readonly end: number;
};
/** The `DEFINER` clause of a statement that creates a stored object. */
export type DefinerSlot = {
  readonly kind: "definer";
  /** What takes its place, so that the words around it stay apart. */
  readonly filler: "" | " ";
  readonly start: number;
  readonly end: number;
};
/** A place where Lando can write something else for the server to read. */
export type StatementSlot = CollationSlot | SqlModeSlot | DatabaseNameSlot | DefinerSlot;

const slotAt = (token: SqlToken | undefined, charset: string | undefined): ReadonlyArray<CollationSlot> => {
  if (token === undefined || token.kind === "symbol" || isWord(token, "default")) return [];
  const inset = token.kind === "quoted" ? 1 : 0;
  return [
    {
      kind: "collation",
      name: token.text.toLowerCase(),
      charset,
      start: token.start + inset,
      end: token.end - inset,
    },
  ];
};

const charsetName = (token: SqlToken): string => canonicalCharset(token.text.toLowerCase());

/** Index of the parenthesis that closes the one at `open`. */
const closingIndex = (tokens: ReadonlyArray<SqlToken>, open: number): number => {
  let depth = 0;
  for (let index = open; index < tokens.length; index += 1) {
    if (isSymbol(tokens[index], "(")) depth += 1;
    else if (isSymbol(tokens[index], ")")) depth -= 1;
    if (depth === 0) return index;
  }
  return tokens.length;
};

const DEFAULT_WORDS = ["null", "true", "false"];
const DEFAULT_CALLS = [
  ...["now", "sysdate", "curdate", "curtime", "current_timestamp", "current_date", "current_time"],
  ...["localtime", "localtimestamp", "utc_timestamp", "utc_date", "utc_time", "unix_timestamp"],
  ...["current_user", "uuid"],
];
const COLUMN_ATTRIBUTES = [
  ...["null", "comment", "auto_increment", "unique", "primary", "key", "references", "check", "constraint"],
  ...["column_format", "storage", "engine_attribute", "secondary_engine_attribute"],
  ...["visible", "invisible", "compressed", "first", "after"],
];

/**
 * Index just past a column's default value and before what follows it. Returns `undefined` unless the
 * value is a plain literal, a known call, or a parenthesized expression, and the next word can only
 * start another attribute: `CASE ... END`, `1 + 1`, and `'a' COLLATE x` all go on past their start.
 */
const afterDefaultValue = (tokens: ReadonlyArray<SqlToken>, from: number): number | undefined => {
  const isDigits = (index: number): boolean =>
    tokens[index]?.kind === "word" && /^\d+(?:e\d+)?$/u.test(tokens[index]?.text ?? "");
  let index = from;
  const first = tokens[index];
  const signed = isSymbol(first, "-") || isSymbol(first, "+");
  if (signed) index += 1;
  if (isDigits(index) || isSymbol(tokens[index], ".")) {
    if (isDigits(index)) index += 1;
    if (isSymbol(tokens[index], ".")) index += isDigits(index + 1) ? 2 : 1;
  } else if (signed || first === undefined) return undefined;
  else if (first.kind === "quoted") index += 1;
  else if (first.kind === "word" && /^(?:_[a-z0-9]+|n|b|x)$/u.test(first.text)) {
    if (tokens[index + 1]?.kind !== "quoted") return undefined;
    index += 2;
  } else if (isWord(first, ...DEFAULT_WORDS)) index += 1;
  else if (isSymbol(first, "(") || isWord(first, ...DEFAULT_CALLS)) {
    if (!isSymbol(first, "(")) index += 1;
    if (isSymbol(tokens[index], "(")) index = closingIndex(tokens, index) + 1;
  } else return undefined;
  const next = tokens[index];
  const ends =
    index === tokens.length ||
    isWord(next, ...COLUMN_ATTRIBUTES) ||
    (isWord(next, "not") && isWord(tokens[index + 1], "null")) ||
    (isWord(next, "on") && isWord(tokens[index + 1], "update"));
  return ends ? index : undefined;
};

/**
 * Finds `COLLATE` options in one clause: database options, table options, or a column definition.
 * Tokens inside parentheses are never options. Reading stops at a word in `stops`, where an
 * expression, a query, or partitions begin, and at a default value whose end is not certain.
 */
const clauseSlots = (
  clause: ReadonlyArray<SqlToken>,
  stops: ReadonlyArray<string>,
): ReadonlyArray<CollationSlot> => {
  const names: SqlToken[] = [];
  const charsets = new Set<string>();
  let depth = 0;
  for (let index = 0; index < clause.length; index += 1) {
    const token = clause[index];
    if (isSymbol(token, "(")) depth += 1;
    else if (isSymbol(token, ")")) depth -= 1;
    if (depth > 0 || token?.kind !== "word") continue;
    if (stops.includes(token.text)) break;
    const next = clause[index + 1];
    const isSet = token.text === "character" && isWord(next, "set");
    if (isSet || token.text === "charset") {
      const value = optionValue(clause, index + (isSet ? 2 : 1));
      if (value !== undefined && !isWord(value, "default")) charsets.add(charsetName(value));
    } else if (token.text === "collate") {
      const value = optionValue(clause, index + 1);
      if (value !== undefined) names.push(value);
    } else if (token.text === "default" && !isWord(next, "character", "charset", "collate", "encryption")) {
      const after = afterDefaultValue(clause, index + 1);
      if (after === undefined) break;
      index = after - 1;
    }
  }
  // Two character sets contradict each other, and the server says so.
  return charsets.size > 1 ? [] : names.flatMap((name) => slotAt(name, [...charsets][0]));
};

/** Splits at commas outside parentheses. */
const splitClauses = (tokens: ReadonlyArray<SqlToken>): ReadonlyArray<ReadonlyArray<SqlToken>> => {
  const clauses: SqlToken[][] = [[]];
  let depth = 0;
  for (const token of tokens) {
    if (isSymbol(token, "(")) depth += 1;
    else if (isSymbol(token, ")")) depth -= 1;
    if (depth === 0 && isSymbol(token, ",")) clauses.push([]);
    else clauses.at(-1)?.push(token);
  }
  return clauses;
};

const COLUMN_STOPS = ["as", "generated", "check"];
const TABLE_STOPS = ["as", "select", "partition", "values", "table"];

const columnListSlots = (tokens: ReadonlyArray<SqlToken>) =>
  // The first token is the column's name, or the word that starts a key or constraint.
  splitClauses(tokens).flatMap((clause) => clauseSlots(clause.slice(1), COLUMN_STOPS));

const alterTableSlots = (spec: ReadonlyArray<SqlToken>) => {
  const [verb] = spec;
  if (!isWord(verb, "add", "modify", "change"))
    return isWord(verb, "collate", "default", "character", "charset", "convert", "engine", "comment")
      ? clauseSlots(spec, TABLE_STOPS)
      : [];
  const definition = isWord(spec[1], "column") ? spec.slice(2) : spec.slice(1);
  return isSymbol(definition[0], "(")
    ? columnListSlots(definition.slice(1, closingIndex(definition, 0)))
    : clauseSlots(definition.slice(isWord(verb, "change") ? 2 : 1), COLUMN_STOPS);
};

/** Skips `IF [NOT] EXISTS` and a name such as `app`.`users`. */
const afterName = (tokens: ReadonlyArray<SqlToken>, from: number): number => {
  let index = from;
  if (isWord(tokens[index], "if")) index += isWord(tokens[index + 1], "not") ? 3 : 2;
  index += 1;
  while (isSymbol(tokens[index], ".")) index += 2;
  return index;
};

/**
 * The name in ``ALTER DATABASE `source` CHARACTER SET x COLLATE y``, which mysqldump and mariadb-dump
 * write around a trigger or routine to restore the collation its database had. Nothing else matches.
 */
export const databaseNameSlots = (
  tokens: ReadonlyArray<SqlToken>,
  ansiQuotes: boolean,
): ReadonlyArray<DatabaseNameSlot> => {
  const [alter, database, name, character, set, , collate] = tokens;
  const isWritten =
    tokens.length === 8 &&
    isWord(alter, "alter") &&
    isWord(database, "database") &&
    isWord(character, "character") &&
    isWord(set, "set") &&
    isWord(collate, "collate");
  if (!isWritten || name === undefined || !isQuotedName(name, ansiQuotes)) return [];
  const { text, quote = "`", start, end } = name;
  return [{ kind: "database-name", name: text.replaceAll(quote + quote, quote), start, end }];
};

/** Index just past one side of an account: a quoted name, or bare text such as `10.0.%`. */
const afterAccountPart = (tokens: ReadonlyArray<SqlToken>, from: number): number => {
  if (tokens[from]?.kind === "quoted") return from + 1;
  let index = from;
  while (
    (tokens[index]?.kind === "word" ||
      [".", "%", ":", "-"].some((symbol) => isSymbol(tokens[index], symbol))) &&
    (index === from || tokens[index]?.start === tokens[index - 1]?.end)
  )
    index += 1;
  return index;
};

/** Index just past `user@host` or `CURRENT_USER`, or `undefined` for anything else. */
const afterAccount = (tokens: ReadonlyArray<SqlToken>, from: number): number | undefined => {
  if (isWord(tokens[from], "current_user") && !isSymbol(tokens[from + 1], "@")) {
    if (!isSymbol(tokens[from + 1], "(")) return from + 1;
    return isSymbol(tokens[from + 2], ")") ? from + 3 : undefined;
  }
  const at = afterAccountPart(tokens, from);
  if (at === from || !isSymbol(tokens[at], "@")) return undefined;
  const end = afterAccountPart(tokens, at + 1);
  return end === at + 1 ? undefined : end;
};

/** What a `CREATE` statement makes: where the word for it stands, and its definer clause before that. */
const createdObject = (
  tokens: ReadonlyArray<SqlToken>,
): { readonly object: number; readonly definer?: number } => {
  if (!isWord(tokens[0], "create")) return { object: -1 };
  let index = isWord(tokens[1], "or") && isWord(tokens[2], "replace") ? 3 : 1;
  if (isWord(tokens[index], "algorithm") && isSymbol(tokens[index + 1], "=")) index += 3;
  const isDefiner = isWord(tokens[index], "definer") && isSymbol(tokens[index + 1], "=");
  const after = isDefiner ? afterAccount(tokens, index + 2) : undefined;
  const object = after ?? index;
  return {
    object: isWord(tokens[object], "aggregate") ? object + 1 : object,
    ...(after === undefined ? {} : { definer: index }),
  };
};

/** Where a routine's parameters and the type it returns name a collation. `from` is where its name starts. */
const routineSlots = (tokens: ReadonlyArray<SqlToken>, from: number): ReadonlyArray<CollationSlot> => {
  const open = afterName(tokens, from);
  if (!isSymbol(tokens[open], "(")) return [];
  const close = closingIndex(tokens, open);
  const parameters = splitClauses(tokens.slice(open + 1, close)).flatMap((parameter) =>
    clauseSlots(parameter.slice(isWord(parameter[0], "in", "out", "inout") ? 2 : 1), []),
  );
  if (!isWord(tokens[close + 1], "returns")) return parameters;
  // The type ends where its options do, and the body can follow.
  const options = isSymbol(tokens[close + 3], "(") ? closingIndex(tokens, close + 3) + 1 : close + 3;
  let end = options;
  if (isWord(tokens[end], "charset")) end += 2;
  else if (isWord(tokens[end], "character") && isWord(tokens[end + 1], "set")) end += 3;
  if (isWord(tokens[end], "collate")) end += 2;
  return [...parameters, ...clauseSlots(tokens.slice(options, end), [])];
};

/**
 * Where a `CREATE` or `ALTER` statement for a database, table, or routine names a collation as an option
 * or as part of a type.
 */
export const ddlCollationSlots = (tokens: ReadonlyArray<SqlToken>): ReadonlyArray<CollationSlot> => {
  const { object } = createdObject(tokens);
  if (isWord(tokens[object], "function", "procedure")) return routineSlots(tokens, object + 1);
  const creating = isWord(tokens[0], "create");
  let index = 1;
  while (isWord(tokens[index], "or", "replace", "temporary", "online", "ignore")) index += 1;
  if (isWord(tokens[index], "database", "schema")) {
    // `ALTER DATABASE COLLATE x` names no database.
    const unnamed = !creating && isWord(tokens[index + 1], "default", "character", "charset", "collate");
    return clauseSlots(tokens.slice(unnamed ? index + 1 : afterName(tokens, index + 1)), []);
  }
  if (!isWord(tokens[index], "table")) return [];
  const body = afterName(tokens, index + 1);
  if (!creating) return splitClauses(tokens.slice(body)).flatMap((spec) => alterTableSlots(spec));
  if (!isSymbol(tokens[body], "(")) return clauseSlots(tokens.slice(body), TABLE_STOPS);
  // `CREATE TABLE t (SELECT ...)` and `CREATE TABLE t (LIKE other)` define no columns.
  if (isWord(tokens[body + 1], "select", "like", "with")) return [];
  const close = closingIndex(tokens, body);
  return [
    ...columnListSlots(tokens.slice(body + 1, close)),
    ...clauseSlots(tokens.slice(close + 1), TABLE_STOPS),
  ];
};

/** One `target = value` of a `SET` statement that acts on the session. */
export type SetAssignment =
  | {
      readonly _tag: "variable" | "session";
      readonly name: string;
      readonly value: ReadonlyArray<SqlToken>;
    }
  | { readonly _tag: "names"; readonly charset: SqlToken; readonly collation?: SqlToken };

/** The lower-case name a token spells, unless a server could read it as another one. */
const plainName = (token: SqlToken | undefined): string | undefined =>
  token !== undefined && token.kind !== "symbol" && /^[\w$]+$/u.test(token.text)
    ? token.text.toLowerCase()
    : undefined;

/**
 * The user variable that `text` starts with, given from just after its `@`, in lower case. It is
 * `undefined` when the name could be another variable's too: a server can take `é` for `e`, and drop a
 * blank at the end.
 */
export const variableName = (text: string): string | undefined => {
  const [, bare, , quoted] =
    /^(?:([\w$.]{1,64})(?![\w$.\x80-\xff])|(['"`])([\w$.]{1,64})\2(?!\2))/u.exec(text) ?? [];
  return (bare ?? quoted)?.toLowerCase();
};

const variableAt = (tokens: ReadonlyArray<SqlToken>, at: number): string | undefined => {
  const name = tokens[at + 1];
  if (name === undefined || name.start !== tokens[at]?.end) return undefined;
  const { text, quote = "" } = name;
  return variableName(quote + text + quote);
};

/** The user variable `tokens` spell and nothing else, as in `@a`. */
export const userVariable = (tokens: ReadonlyArray<SqlToken>): string | undefined =>
  tokens.length === 2 && isSymbol(tokens[0], "@") ? variableAt(tokens, 0) : undefined;

/** The session setting `tokens` name and nothing else, as in `@@a`, `@@session.a`, or `SESSION a`. */
export const sessionSetting = (tokens: ReadonlyArray<SqlToken>): string | undefined => {
  const system = isSymbol(tokens[0], "@") && isSymbol(tokens[1], "@");
  const [scope, dot, name] = system ? tokens.slice(2) : tokens;
  if (tokens.length === (system ? 3 : 1)) return plainName(scope);
  if (!isWord(scope, "session", "local")) return undefined;
  if (!system) return tokens.length === 2 ? plainName(dot) : undefined;
  return tokens.length === 5 && isSymbol(dot, ".") ? plainName(name) : undefined;
};

const setAssignment = (clause: ReadonlyArray<SqlToken>): SetAssignment | undefined => {
  const isNames = isWord(clause[0], "names");
  const at = isWord(clause[0], "character") && isWord(clause[1], "set") ? 2 : 1;
  if (isNames || at === 2 || isWord(clause[0], "charset")) {
    const [charset, collate, collation] = clause.slice(at);
    if (charset === undefined || charset.kind === "symbol") return undefined;
    if (collate === undefined) return { _tag: "names", charset };
    const isWhole = isNames && isWord(collate, "collate") && clause.length === 4;
    return isWhole && collation !== undefined ? { _tag: "names", charset, collation } : undefined;
  }
  const equals = clause.findIndex((token) => isSymbol(token, "="));
  if (equals === -1) return undefined;
  const target = clause.slice(0, isSymbol(clause[equals - 1], ":") ? equals - 1 : equals);
  const value = clause.slice(equals + 1);
  const variable = userVariable(target);
  if (variable !== undefined) return { _tag: "variable", name: variable, value };
  const setting = sessionSetting(target);
  return setting === undefined ? undefined : { _tag: "session", name: setting, value };
};

/**
 * Reads a `SET` statement's assignments in order. Returns `undefined` when one of them has a target
 * that is not a plain user variable or session setting, because it could be any of them.
 */
export const setAssignments = (tokens: ReadonlyArray<SqlToken>): ReadonlyArray<SetAssignment> | undefined => {
  const transaction = isWord(tokens[1], "session", "local", "global") ? 2 : 1;
  // `SET SESSION TRANSACTION ISOLATION LEVEL ...` and `SET TRANSACTION READ ONLY` assign nothing.
  if (isWord(tokens[transaction], "transaction") && isWord(tokens[transaction + 1], "isolation", "read"))
    return [];
  const clauses = splitClauses(tokens.slice(1));
  const assignments = clauses.flatMap((clause) => setAssignment(clause) ?? []);
  return assignments.length === clauses.length ? assignments : undefined;
};

const sqlModeSlots = (list: ReadonlyArray<SqlToken>, ansiQuotes: boolean): ReadonlyArray<SqlModeSlot> => {
  const [token] = list;
  if (list.length !== 1 || token === undefined || token.kind === "symbol") return [];
  if (!SQL_MODE_LIST.test(token.text) || isQuotedName(token, ansiQuotes)) return [];
  const { text: value, quote = "'", start, end } = token;
  return [{ kind: "sql-mode", value, quote, start, end }];
};

/** The slot a session assignment opens, if its value is a literal collation name or list of SQL modes. */
export const sessionSlots = (
  assignment: SetAssignment,
  ansiQuotes: boolean,
): ReadonlyArray<StatementSlot> => {
  switch (assignment._tag) {
    case "variable":
      return [];
    case "session":
      if (assignment.name === "sql_mode") return sqlModeSlots(assignment.value, ansiQuotes);
      return assignment.name === "collation_connection" && assignment.value.length === 1
        ? slotAt(assignment.value[0], undefined)
        : [];
    case "names": {
      const { charset, collation } = assignment;
      return slotAt(collation, isWord(charset, "default") ? undefined : charsetName(charset));
    }
    default:
      return assignment satisfies never;
  }
};

const STORED_PROGRAMS = ["procedure", "function", "trigger", "event", "package"];

/**
 * The text to take out so that a `CREATE` for a view, trigger, routine, or event names no definer: the
 * clause and the blanks after it, or the whole version comment when it holds nothing else.
 */
export const definerSlots = (text: string, tokens: ReadonlyArray<SqlToken>): ReadonlyArray<DefinerSlot> => {
  const { object, definer } = createdObject(tokens);
  if (definer === undefined) return [];
  const isStoredObject =
    isWord(tokens[object], "view", ...STORED_PROGRAMS) ||
    (isWord(tokens[object], "sql") && isWord(tokens[object + 1], "security"));
  const clause = tokens.slice(definer, isWord(tokens[object - 1], "aggregate") ? object - 1 : object);
  const [first, last] = [clause[0], clause.at(-1)];
  // A comment inside the clause could reach past it.
  const isPlain = clause
    .slice(1)
    .every((token, index) => /^\s*$/u.test(text.slice(clause[index]?.end, token.start)));
  if (!isStoredObject || !isPlain || first === undefined || last === undefined) return [];
  const opener = /\/\*M?!\d*[ \t]*$/u.exec(text.slice(0, first.start));
  const closer = /^[ \t]*\*\/[ \t]*/u.exec(text.slice(last.end));
  const whole = opener !== null && closer !== null;
  const blanks = /^[ \t]*/u.exec(text.slice(last.end))?.[0].length ?? 0;
  const start = whole ? opener.index : first.start;
  const end = last.end + (whole ? closer[0].length : blanks);
  const joins = /[\w$\x80-\xff]{2}/u.test(text.slice(start - 1, start) + text.slice(end, end + 1));
  return [{ kind: "definer", start, end, filler: joins ? " " : "" }];
};

/** Names what decides how quotes read, in code, a quoted name, or a string that could be run. */
const QUOTING_CHANGE =
  /sql_mode|character_set_client|(?:\bset|,)\s*(?:names|charset|character\s+set)\s+(?!from\b|into\b|as\b)[\w'"`]/iu;

/**
 * Why a statement with a semicolon inside cannot be followed. The server runs what comes after one as a
 * statement of its own, unless it belongs to a stored program's body, and bodies are not parsed here. A
 * program that ends in `END` goes on when nothing in it could change how the rest of the dump reads, so
 * a routine that sets `sql_mode` for itself stops the reading too, which is rare and safe.
 */
export const afterSemicolon = (
  tokens: ReadonlyArray<SqlToken>,
): "unknown-statement" | "session-change" | undefined => {
  const last = tokens.findLastIndex((token) => !isSymbol(token, ";"));
  const first = tokens.findIndex((token) => isSymbol(token, ";"));
  if (first === -1 || first > last) return undefined;
  // As in `END`, `END IF`, and `END LOOP label`.
  const isProgram =
    isWord(tokens[createdObject(tokens).object], ...STORED_PROGRAMS) &&
    tokens.slice(last - 2, last + 1).some((token) => isWord(token, "end"));
  if (!isProgram) return "unknown-statement";
  const rest = tokens.slice(first).map(({ text }) => text);
  return QUOTING_CHANGE.test(rest.join(" ")) ? "session-change" : undefined;
};

const REPLICATION_SETTINGS = [
  ["session", "sql_log_bin"],
  ["global", "gtid_purged"],
] as const;

/**
 * Whether a statement does nothing but `SET @@SESSION.SQL_LOG_BIN = ...` or `SET @@GLOBAL.GTID_PURGED = ...`
 * with a value the dump tools write. Another value could be an expression that does something itself.
 */
export const isReplicationSetting = (tokens: ReadonlyArray<SqlToken>): boolean => {
  const [set, at, secondAt, scope, dot, name, equals, ...value] = tokens;
  return (
    isWord(set, "set") &&
    isSymbol(at, "@") &&
    isSymbol(secondAt, "@") &&
    isSymbol(dot, ".") &&
    isSymbol(equals, "=") &&
    REPLICATION_SETTINGS.some(([where, setting]) => isWord(scope, where) && isWord(name, setting)) &&
    (userVariable(value) !== undefined ||
      // Two strings are the `'+'` that mysqldump writes for MySQL 8.0, and the set after it.
      (value.length > 0 &&
        value.every(
          ({ kind, text }) => kind === "quoted" || /^(?:\d+|on|off|true|false|default)$/u.test(text),
        )))
  );
};

/**
 * The user variables tokens name, in lower case, whether they read or set them. A name is `undefined`
 * when it can be spelled several ways, so that it could be any variable.
 */
export const userVariables = (tokens: ReadonlyArray<SqlToken>): ReadonlyArray<string | undefined> => {
  const names: Array<string | undefined> = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const at = tokens[index];
    if (at === undefined || !isSymbol(at, "@")) continue;
    const before = tokens[index - 1];
    const next = tokens[index + 1];
    // `@@name` is a setting, and an `@` right after a quote belongs to an account, as in `'app'@'%'`.
    if (isSymbol(next, "@")) index += 1;
    else if (next === undefined || (before?.kind === "quoted" && before.end === at.start)) continue;
    else names.push(variableAt(tokens, index));
  }
  return names;
};

/** Words that change how the rest of a dump reads, or run something that could. */
const SESSION_WORDS = ["sql_mode", "character_set_client", "names", "charset", "character"];
const PROGRAM_WORDS = ["begin", "call", "delimiter", "execute", "prepare"];

/** Whether a statement of an unknown kind could change the SQL mode or the client character set. */
export const mayChangeSession = (tokens: ReadonlyArray<SqlToken>, ansiQuotes: boolean): boolean =>
  tokens.some((token, index) => {
    if (token.kind === "word") return isWord(token, ...SESSION_WORDS, ...PROGRAM_WORDS);
    // A quoted name can be the target of an assignment; the text of a string never is.
    const isTarget = isSymbol(tokens[index + 1], "=") || isSymbol(tokens[index + 1], ":");
    return isQuotedName(token, ansiQuotes) && isTarget && SESSION_WORDS.includes(token.text.toLowerCase());
  });

/** The SQL a string holds, or `undefined` when it has escapes other than for its own quote. */
export const quotedSql = ({ text, quote = "'" }: SqlToken): string | undefined => {
  const sql = text.replaceAll(quote + quote, quote).replaceAll(`\\${quote}`, quote);
  return sql.includes("\\") ? undefined : sql;
};
