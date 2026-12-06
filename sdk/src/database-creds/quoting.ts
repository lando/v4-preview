/**
 * Quote a MySQL or MariaDB identifier so the server reads exactly `value`, whatever it contains.
 * Backtick quoting is independent of `sql_mode`.
 */
export const quoteMysqlIdentifier = (value: string): string => `\`${value.replaceAll("`", "``")}\``;

/** Quote a PostgreSQL identifier so the server reads exactly `value`, keeping its case. */
export const quotePostgresIdentifier = (value: string): string => `"${value.replaceAll('"', '""')}"`;

/** Quote a SQL Server identifier so the server reads exactly `value`, whatever it contains. */
export const quoteMssqlIdentifier = (value: string): string => `[${value.replaceAll("]", "]]")}]`;

/** Quote a SQL Server Unicode string literal holding exactly `value`. */
export const quoteMssqlString = (value: string): string => `N'${value.replaceAll("'", "''")}'`;
