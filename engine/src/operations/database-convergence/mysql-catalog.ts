import { markedResultSets } from "./observation.ts";

export const lit = (value: string): string => `'${value.replaceAll("'", "''")}'`;

export const lines = (stdout: string): string[] =>
  stdout
    .split(/\r?\n/u)
    .map((entry) => entry.trimEnd())
    .filter((entry) => entry.length > 0);

export type UserRow = { readonly user: string; readonly host: string; readonly plugin: string };

export interface MysqlCatalog {
  readonly userRows: readonly UserRow[];
  readonly schemaPresent: boolean;
  readonly partialRevokes: boolean;
}

export type MysqlCatalogRead =
  | { readonly kind: "read"; readonly catalog: MysqlCatalog }
  /** The client stopped at a required read: its result set never finished. */
  | { readonly kind: "failed"; readonly at: "users" | "schemas" | "partial-revokes" }
  | { readonly kind: "malformed" };

// Two columns: a user row has three and a safe schema name has no tab, so no row can pose as one.
const marker = (name: string) => `lando\t${name}`;
const select = (name: string) => `SELECT 'lando', '${name}';`;

/**
 * The selected administrator's three catalog reads in one client session. The optional
 * `@@partial_revokes` read comes last: MariaDB and older MySQL lack the variable, and the
 * client stops at the first error, so its failure cannot hide the required result sets.
 */
export const mysqlCatalogScript = (desired: { readonly user: string; readonly database: string }): string =>
  [
    select("users"),
    `SELECT User, Host, plugin FROM mysql.user WHERE (User = ${lit(desired.user)} AND Host = '%') OR (User = 'root' AND Host IN ('%', 'localhost')) ORDER BY User, FIELD(Host, '%', 'localhost');`,
    select("schemas"),
    `SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ${lit(desired.database)};`,
    select("partial-revokes"),
    "SELECT @@partial_revokes;",
    select("end"),
  ].join("\n");

const userRow = (line: string): UserRow | undefined => {
  const [user, host, plugin, ...extra] = line.split("\t");
  return user === undefined || host === undefined || extra.length > 0
    ? undefined
    : { user, host, plugin: plugin ?? "" };
};

const unknownPartialRevokes =
  /^ERROR 1193 \(HY000\)(?: at line \d+)?: Unknown system variable 'partial_revokes'$/mu;

export const parseMysqlCatalog = (
  database: string,
  result: { readonly stdout: string; readonly stderr: string; readonly exitCode: number },
): MysqlCatalogRead => {
  const { sets, closed } = markedResultSets(
    lines(result.stdout),
    [marker("users"), marker("schemas"), marker("partial-revokes")],
    marker("end"),
  );
  const [users, schemas, partial] = sets;
  if (users === undefined || schemas === undefined || partial === undefined)
    return result.exitCode === 0
      ? { kind: "malformed" }
      : { kind: "failed", at: schemas === undefined ? "users" : "schemas" };
  const userRows = users.map(userRow);
  if (userRows.some((row) => row === undefined) || schemas.length > 1) return { kind: "malformed" };
  const rows = userRows.filter((row): row is UserRow => row !== undefined);
  const schemaPresent = schemas[0] === database;
  // MariaDB and older MySQL lack the variable, which is off for them; any other failure at this
  // read observed nothing, so it fails rather than guessing.
  if (result.exitCode !== 0)
    return !closed && partial.length === 0 && unknownPartialRevokes.test(result.stderr)
      ? { kind: "read", catalog: { userRows: rows, schemaPresent, partialRevokes: false } }
      : { kind: "failed", at: "partial-revokes" };
  const [value, ...extra] = partial;
  if (!closed || value === undefined || extra.length > 0) return { kind: "malformed" };
  return {
    kind: "read",
    catalog: { userRows: rows, schemaPresent, partialRevokes: /^(?:1|ON)$/iu.test(value) },
  };
};
