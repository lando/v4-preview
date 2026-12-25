import { mssqlBootRecoveredFragment } from "@lando/sdk/database-creds";

/**
 * Catalog SQL Server liveness. A successful `SELECT 1` is up. The tools18 diagnostic for a refused
 * `sa` login is up only once this boot's error log finished recovering, because a server still
 * starting refuses the same login it later accepts. Every other answer, including a refusal for
 * another user, is not up.
 */
export const mssqlHealthcheck = (port: number): readonly string[] => [
  "/bin/sh",
  "-c",
  `export SQLCMDPASSWORD="$MSSQL_SA_PASSWORD"
out=$(LC_ALL=C "$@" 2>&1) && exit 0
case "$out" in
  "Sqlcmd: Error: Microsoft ODBC Driver 18 for SQL Server : Login failed for user 'sa'..")
${mssqlBootRecoveredFragment} ;;
  *) exit 1 ;;
esac`,
  "lando-mssql-health",
  "/opt/mssql-tools18/bin/sqlcmd",
  "-S",
  `localhost,${port}`,
  "-U",
  "sa",
  "-C",
  "-b",
  "-r1",
  "-d",
  "master",
  "-l",
  "2",
  "-t",
  "2",
  "-Q",
  "SET NOCOUNT ON; SELECT 1;",
];
