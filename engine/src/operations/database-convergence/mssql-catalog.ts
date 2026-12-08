import { quoteMssqlString } from "@lando/sdk/database-creds";
import { markedResultSets } from "./observation.ts";
import type { AdminProof } from "./types.ts";

export const mssqlAdministratorProofSql = [
  "SELECT CASE WHEN ORIGINAL_LOGIN() = N'sa' AND IS_SRVROLEMEMBER(N'sysadmin') = 1 THEN N'1' ELSE N'0' END;",
  "SELECT CAST(is_disabled AS int) FROM sys.server_principals WHERE name = N'sa';",
] as const;

export const mssqlManagedProofSql =
  "SELECT CASE WHEN ORIGINAL_LOGIN() = N'lando_admin' AND IS_SRVROLEMEMBER(N'sysadmin') = 1 THEN 1 ELSE 0 END;";

const SIBLINGS_MAX = 17;

/** The read-only facts one sqlcmd session gathers as the selected administrator. */
export interface MssqlCatalogQuery {
  readonly proof?: AdminProof;
  readonly database: string;
  readonly reserved: boolean;
  readonly siblings: boolean;
}

export interface MssqlCatalog {
  readonly proof?: { readonly holds: boolean; readonly disabled: boolean };
  /** Absent when the catalog positively lists no database of the requested name. */
  readonly databaseState?: string;
  readonly reservedLogins?: number;
  readonly siblings?: readonly string[];
}

type Section = {
  readonly name: string;
  readonly sql: readonly string[];
  readonly rows: (values: readonly string[]) => boolean;
};

const sections = (query: MssqlCatalogQuery): readonly Section[] => [
  ...(query.proof === undefined
    ? []
    : [
        {
          name: "proof",
          sql: query.proof === "managed" ? [mssqlManagedProofSql] : mssqlAdministratorProofSql,
          rows: (values: readonly string[]) =>
            values.length === (query.proof === "managed" ? 1 : 2) &&
            values.every((value) => value === "0" || value === "1"),
        },
      ]),
  {
    name: "database",
    sql: [
      `SELECT state_desc COLLATE DATABASE_DEFAULT FROM sys.databases WHERE name = ${quoteMssqlString(query.database)};`,
    ],
    rows: (values) => values.length <= 1 && values.every((value) => /^[A-Z_]+$/u.test(value)),
  },
  ...(query.reserved
    ? [
        {
          name: "reserved",
          sql: ["SELECT COUNT(*) FROM sys.server_principals WHERE name = N'lando_admin';"],
          rows: (values: readonly string[]) => values.length === 1 && /^\d+$/u.test(values[0] ?? ""),
        },
      ]
    : []),
  // Last, so a database name that looks like a marker cannot shift an earlier section.
  ...(query.siblings
    ? [
        {
          name: "siblings",
          sql: [`SELECT TOP (${SIBLINGS_MAX}) name FROM sys.databases WHERE database_id > 4 ORDER BY name;`],
          rows: (values: readonly string[]) => values.length <= SIBLINGS_MAX,
        },
      ]
    : []),
];

const marker = (name: string) => `lando:${name}`;

/** Each result set follows its own marker and a final marker closes the script. */
export const mssqlCatalogScript = (query: MssqlCatalogQuery): string =>
  [
    "SET NOCOUNT ON;",
    ...sections(query).flatMap(({ name, sql }) => [`SELECT N'${marker(name)}';`, ...sql]),
    `SELECT N'${marker("end")}';`,
  ].join("\n");

/**
 * Reads every requested result set or none: a missing marker, an extra row, or a missing final
 * marker returns undefined, so a failed or partial read never looks like an empty inventory.
 */
export const parseMssqlCatalog = (query: MssqlCatalogQuery, stdout: string): MssqlCatalog | undefined => {
  const planned = sections(query);
  const read = markedResultSets(
    stdout
      .split(/\r?\n/u)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0),
    planned.map((section) => marker(section.name)),
    marker("end"),
  );
  if (!read.closed) return undefined;
  const rows = new Map<string, readonly string[]>();
  for (const [index, section] of planned.entries()) {
    const values = read.sets[index] ?? [];
    if (!section.rows(values)) return undefined;
    rows.set(section.name, values);
  }
  const proof = rows.get("proof");
  const databaseState = rows.get("database")?.[0];
  const reserved = rows.get("reserved")?.[0];
  const siblings = rows.get("siblings");
  return {
    ...(proof === undefined ? {} : { proof: { holds: proof[0] === "1", disabled: proof[1] === "1" } }),
    ...(databaseState === undefined ? {} : { databaseState }),
    ...(reserved === undefined ? {} : { reservedLogins: Number(reserved) }),
    ...(siblings === undefined ? {} : { siblings }),
  };
};
