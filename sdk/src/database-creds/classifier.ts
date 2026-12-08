import type { DatabaseClientCheckResult, DatabaseClientCheckState } from "../schema/index.ts";
import type { DatabaseFamily } from "./families.ts";

export type { DatabaseClientCheckResult, DatabaseClientCheckState } from "../schema/index.ts";

/** `starting` is a server that answered but is not yet accepting the login; it proves nothing. */
type Diagnosis = Extract<DatabaseClientCheckState, "rejected" | "database-missing"> | "starting";

/** Reads one output line's diagnostic head; a line it does not recognize says nothing. */
type LineDiagnosis = (line: string) => Diagnosis | undefined;

/**
 * Error numbers the client prints at the start of a diagnostic line. Every other condition the
 * message text names follows a quoted login, host, or database name, so only the head decides.
 */
const byNumber =
  (head: RegExp, numbers: ReadonlyMap<string, Diagnosis>): LineDiagnosis =>
  (line) => {
    const number = head.exec(line)?.groups?.number;
    return number === undefined ? undefined : numbers.get(number);
  };

/** The first matching message head decides; the quoted names after it never do. */
const byMessage =
  (head: RegExp, messages: ReadonlyArray<readonly [RegExp, Diagnosis]>): LineDiagnosis =>
  (line) => {
    const message = head.exec(line)?.groups?.message;
    return message === undefined ? undefined : messages.find(([pattern]) => pattern.test(message))?.[1];
  };

const anyOf =
  (...diagnoses: ReadonlyArray<LineDiagnosis>): LineDiagnosis =>
  (line) =>
    diagnoses.map((diagnose) => diagnose(line)).find((diagnosis) => diagnosis !== undefined);

/** `ERROR 1045 (28000): ...`, or `ERROR 1049 (42000) at line 1: ...` from a batch. */
const mysqlProtocol = byNumber(
  /^ERROR (?<number>\d+) \([0-9A-Z]{5}\)(?: at line \d+)?: /u,
  new Map([
    ["1045", "rejected"],
    ["1044", "database-missing"],
    ["1049", "database-missing"],
  ]),
);

/**
 * psql 14+ prints each failed connection attempt as `connection to server at "<host>", port <n>
 * failed: FATAL:  <message>` (the first one prefixed `psql: error: `). Older clients, which
 * custom images still ship, print `psql: error: FATAL:  <message>` (12-13) or
 * `psql: FATAL:  <message>`; a server log carries the bare `FATAL:  <message>`. A database name
 * runs to the end of its message.
 */
const postgres = byMessage(
  /^(?:psql: (?:error: )?)?(?:connection to server (?:at "[^"\n]*"(?: \([^)\n]*\))?, port \d+|on socket "[^"\n]*") failed: )?FATAL: +(?<message>.*)$/u,
  [
    [/^password authentication failed for user "/u, "rejected"],
    [/^database ".*" does not exist$/u, "database-missing"],
    [/^the database system is (?:starting up|not yet accepting connections|in recovery mode)$/u, "starting"],
  ],
);

/** `Authentication failed` is the whole message; mongosh names no database condition. */
const mongodb: LineDiagnosis = (line) =>
  /^(?:MongoServerError|MongoError): Authentication failed\.?$/u.test(line) ? "rejected" : undefined;

/**
 * Startup heads come first: script upgrade mode refuses a login with the same `Login failed for
 * user` head as a wrong password. Its fixed reason must end the message, so a login name that
 * merely contains that reason still reads as a rejection.
 */
const MSSQL_MESSAGES: ReadonlyArray<readonly [RegExp, Diagnosis]> = [
  [
    /^Login failed for user '.*'\. Reason: Server is in script upgrade mode\. Only administrator can connect at this time\.+(?: \[CLIENT: [^\]\n]*\])?$/u,
    "starting",
  ],
  [/^Database '.*' is being recovered\. Waiting until recovery is finished\.+$/u, "starting"],
  [/^Login failed for user '/u, "rejected"],
  [/^Cannot open database ".*" requested by the login\. The login failed\.*$/u, "database-missing"],
];
const MSSQL_NUMBERS: ReadonlyMap<string, Diagnosis> = new Map([
  ["922", "starting"],
  ["18401", "starting"],
  ["18456", "rejected"],
  ["4060", "database-missing"],
]);

/**
 * sqlcmd prints a connection failure after its ODBC driver prefix and a server error as
 * `Msg <n>, Level ...`; the SQL Server error log prefixes each `Logon` entry with a timestamp.
 */
const mssql = anyOf(
  byMessage(/^Sqlcmd: Error: Microsoft ODBC Driver \d+ for SQL Server : (?<message>.*)$/u, MSSQL_MESSAGES),
  byMessage(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+ Logon +(?<message>.*)$/u, MSSQL_MESSAGES),
  byNumber(/^Msg (?<number>\d+), Level \d+, /u, MSSQL_NUMBERS),
  byNumber(
    /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+ Logon +Error: (?<number>\d+), Severity: /u,
    MSSQL_NUMBERS,
  ),
);

/**
 * Heads are matched against output captured from the official images in
 * `sdk/test/database-creds/fixtures`. A missing client, an unreachable server, a TLS
 * failure, or an unrecognized message stays unverified so start never reports a
 * credential problem it cannot prove.
 */
const FAMILY_DIAGNOSES = {
  mysql: mysqlProtocol,
  mariadb: mysqlProtocol,
  postgres,
  mongodb,
  mssql,
} as const satisfies Record<DatabaseFamily, LineDiagnosis>;

const diagnoseLines = (family: DatabaseFamily, stderr: string): ReadonlyArray<Diagnosis | undefined> =>
  stderr.split(/\r?\n/u).map((line) => FAMILY_DIAGNOSES[family](line));

/**
 * Classify one check result. `accepted` requires the client itself to exit zero, because
 * stderr warnings are ordinary; every non-zero result must name the condition to count. Each
 * line is classified only from its diagnostic head. A server that says it is still starting or
 * recovering proves nothing about the login, so that outranks every other line. SQL Server
 * reports a missing database as `Cannot open database` followed by `Login failed for user`, so
 * a database-missing line outranks a rejected one.
 */
export const classifyDatabaseClientResult = (
  family: DatabaseFamily,
  result: DatabaseClientCheckResult,
): DatabaseClientCheckState => {
  if (result.exitCode === 0) return "accepted";
  const diagnoses = diagnoseLines(family, result.stderr);
  if (diagnoses.includes("starting")) return "unverified";
  if (diagnoses.includes("database-missing")) return "database-missing";
  if (diagnoses.includes("rejected")) return "rejected";
  return "unverified";
};

/**
 * Whether a failed result came from a server that answered but is still starting up or
 * recovering (PostgreSQL startup or recovery, SQL Server script upgrade mode or database
 * recovery), so a later attempt can succeed without anything changing.
 */
export const databaseServerStarting = (family: DatabaseFamily, result: DatabaseClientCheckResult): boolean =>
  result.exitCode !== 0 && diagnoseLines(family, result.stderr).includes("starting");
