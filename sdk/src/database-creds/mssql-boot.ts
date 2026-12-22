/**
 * SQL Server writes one boot record per start into `errorlog` and keeps the previous incarnation
 * in `errorlog.1`, so only the current file answers whether this boot finished recovering.
 */
export const MSSQL_LOG_BOOT_STARTED = "SQL Server is starting at normal priority";
export const MSSQL_LOG_READY = "SQL Server is now ready for client connections";
export const MSSQL_LOG_RECOVERY_COMPLETE = "Recovery is complete";

/** The stock error log inside an SQL Server container. */
export const MSSQL_ERROR_LOG_PATH = "/var/opt/mssql/log/errorlog";

/**
 * Points the fragment at another log file. Tests only: it is not a Landofile setting, it is not
 * documented, and nothing but a test should set it.
 */
export const MSSQL_ERROR_LOG_ENV = "LANDO_MSSQL_ERRORLOG";

/** One awk rule per marker; a new start banner clears the markers that came before it. */
const bootRule = (marker: string, body: string) => `index($0, "${marker}") { ${body} }`;

const bootAwk = [
  bootRule(MSSQL_LOG_BOOT_STARTED, "started = NR; ready = 0; recovered = 0"),
  bootRule(MSSQL_LOG_READY, "ready = NR"),
  bootRule(MSSQL_LOG_RECOVERY_COMPLETE, "recovered = NR"),
  "END { exit !(started > 0 && ready > started && recovered > started) }",
].join("\n");

/**
 * The one shell fragment that answers whether the current error log belongs to an incarnation that
 * finished boot recovery: it exits 0 only when both the ready line and `Recovery is complete`
 * follow the last start banner, and 1 when the log is missing, unreadable, or did not recover.
 * Either can come first: recovery usually finishes after the ready line, but a fast boot finishes it
 * just before. A later start banner clears the earlier recovery, and an empty log without a banner
 * proves nothing. The catalog images write UTF-8; dropping NUL bytes makes a UTF-16LE log match the
 * same search. It prints nothing, so no log text can reach a failure, warning, or event.
 */
export const mssqlBootRecoveredFragment = `log=\${${MSSQL_ERROR_LOG_ENV}:-${MSSQL_ERROR_LOG_PATH}}
[ -r "$log" ] || exit 1
tr -d '\\000' < "$log" 2>/dev/null | awk '${bootAwk}' >/dev/null 2>&1 || exit 1
exit 0`;
