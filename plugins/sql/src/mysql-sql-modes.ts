import type { MysqlFamily } from "@lando/sdk/database-creds";
import type { MysqlServer } from "./mysql-collations.ts";

/** The release that decides which SQL modes exist; see `MysqlServer` for `version`. */
export type MysqlRelease = Pick<MysqlServer, "dialect" | "version">;

type SqlModeRule = {
  readonly name: string;
  readonly has: (dialect: MysqlFamily, version: number) => boolean;
  /** Where the data and stored code mean the same without it. Elsewhere they could change. */
  readonly dropsOn: ReadonlyArray<MysqlFamily>;
};

const BOTH = ["mysql", "mariadb"] as const;
const untilMysql8: SqlModeRule["has"] = (dialect, version) => dialect === "mariadb" || version < 80_000;
const onlyMariadb: SqlModeRule["has"] = (dialect) => dialect === "mariadb";
const sinceMariadb103: SqlModeRule["has"] = (dialect, version) => dialect === "mariadb" && version >= 100_300;

/**
 * SQL modes that some release a service can run lacks. A server reports only the modes that are on, so
 * this list stands in for asking it, and a mode that is not here is left to the server. A combination
 * such as `ORACLE` is stored with the modes it turns on, so combinations come first: a refusal names
 * the first match, which is the one the author chose.
 */
const SQL_MODES: ReadonlyArray<SqlModeRule> = [
  // Each changes how SQL parses or what it computes, or turns on other modes that do.
  { name: "ORACLE", has: untilMysql8, dropsOn: [] },
  { name: "MSSQL", has: untilMysql8, dropsOn: [] },
  { name: "MAXDB", has: untilMysql8, dropsOn: [] },
  { name: "DB2", has: untilMysql8, dropsOn: [] },
  { name: "POSTGRESQL", has: untilMysql8, dropsOn: [] },
  { name: "MYSQL323", has: untilMysql8, dropsOn: [] },
  { name: "MYSQL40", has: untilMysql8, dropsOn: [] },
  { name: "EMPTY_STRING_IS_NULL", has: sinceMariadb103, dropsOn: [] },
  { name: "SIMULTANEOUS_ASSIGNMENT", has: sinceMariadb103, dropsOn: [] },
  // Only GRANT reads it, and MySQL 8.0 never creates a user that way.
  { name: "NO_AUTO_CREATE_USER", has: untilMysql8, dropsOn: BOTH },
  // These change only what SHOW CREATE prints.
  { name: "NO_FIELD_OPTIONS", has: untilMysql8, dropsOn: BOTH },
  { name: "NO_KEY_OPTIONS", has: untilMysql8, dropsOn: BOTH },
  { name: "NO_TABLE_OPTIONS", has: untilMysql8, dropsOn: BOTH },
  // Without it an unknown table option fails the load instead of passing with a warning.
  { name: "IGNORE_BAD_TABLE_OPTIONS", has: onlyMariadb, dropsOn: BOTH },
  // MySQL rounds extra fractional digits by default, and MariaDB cuts them off by default. Each mode
  // asks for what the other product always did, which older releases of its own product cannot do.
  {
    name: "TIME_ROUND_FRACTIONAL",
    has: (dialect, version) => dialect === "mariadb" && version >= 100_400,
    dropsOn: ["mysql"],
  },
  {
    name: "TIME_TRUNCATE_FRACTIONAL",
    has: (dialect, version) => dialect === "mysql" && version >= 80_000,
    dropsOn: ["mariadb"],
  },
];

/** A list of names a server reads the same way Lando does; anything else is the server's to judge. */
export const SQL_MODE_LIST = /^[a-z0-9_,]*$/iu;

/** What a server that lacks some of the modes in a list should get instead. */
export type SqlModeVerdict =
  | { readonly _tag: "keep" }
  /** The list without the modes the server lacks, and their names. */
  | { readonly _tag: "drop"; readonly value: string; readonly names: ReadonlyArray<string> }
  | { readonly _tag: "missing"; readonly name: string };

/** Judges the value of a session `sql_mode`. */
export const judgeSqlModes = ({ dialect, version }: MysqlRelease, value: string): SqlModeVerdict => {
  if (!SQL_MODE_LIST.test(value)) return { _tag: "keep" };
  const listed = value.split(",");
  const upper = new Set(listed.map((name) => name.toUpperCase()));
  const lacked = SQL_MODES.filter(({ name, has }) => upper.has(name) && !has(dialect, version));
  const refused = lacked.find(({ dropsOn }) => !dropsOn.includes(dialect));
  if (refused !== undefined) return { _tag: "missing", name: refused.name };
  if (lacked.length === 0) return { _tag: "keep" };
  const names = lacked.map(({ name }) => name);
  return {
    _tag: "drop",
    value: listed.filter((name) => !names.includes(name.toUpperCase())).join(","),
    names,
  };
};

/** Whether a server that rejects a mode does not need it; `undefined` for a name that is not listed. */
export const isDroppableSqlMode = (dialect: MysqlFamily, name: string): boolean | undefined =>
  SQL_MODES.find((rule) => rule.name === name)?.dropsOn.includes(dialect);

/** Whether a release is known to have a mode, for a mode that not every release has. */
export const isKnownSqlMode = ({ dialect, version }: MysqlRelease, name: string): boolean =>
  SQL_MODES.find((rule) => rule.name === name)?.has(dialect, version) === true;
