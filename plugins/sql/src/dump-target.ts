import type { MysqlFamily } from "@lando/sdk/database-creds";
import { commandWarningEvent } from "@lando/sdk/events";
import type { Environment } from "@lando/sdk/schema";
import { DateTime, Effect } from "effect";
import type { SqlExec } from "./actions.ts";
import { checkedSqlExecution } from "./checked-execution.ts";
import type { SqlCreds } from "./creds.ts";
import type { MysqlDumpTarget } from "./dump-adjustments.ts";
import type { SqlCredentialSecrets } from "./environment.ts";
import { mysqlServerCommand } from "./families.ts";
import { parseMysqlServer } from "./mysql-collations.ts";
import type { StopReason, Stopped } from "./mysql-statement-scanner.ts";
import type { SqlPublisher } from "./progress.ts";
import type { DumpAdjustment } from "./schemas.ts";

/** Room for several times the longest list a release prints, about 90 KB on MariaDB 10.11. */
const SERVER_ANSWER_LIMIT = 512 * 1024;

/**
 * Asks the running server which release it is and which collations it has, as the user and with the
 * client the dump loads through. Returns `undefined` for an answer Lando does not recognize, which
 * leaves collations and SQL modes to the server.
 */
export const readDumpTarget = Effect.fn("Sql.readDumpTarget")(function* (
  exec: SqlExec,
  input: {
    readonly service: string;
    readonly family: MysqlFamily;
    readonly creds: SqlCreds;
    readonly env: Environment;
    readonly secrets: () => SqlCredentialSecrets;
  },
) {
  const { service, env, secrets } = input;
  const command = mysqlServerCommand(input.family, input.creds);
  const { stdout } = yield* checkedSqlExecution(exec(service, command, env), {
    service,
    command,
    env,
    secrets,
    stdoutLimit: SERVER_ANSWER_LIMIT,
    deadline: "30 seconds",
  });
  const server = parseMysqlServer(stdout);
  return server === undefined
    ? undefined
    : ({ service, database: input.creds.database, server } satisfies MysqlDumpTarget);
});

/** What stands at the place where Lando stopped changing a dump. */
const STOP_CLAUSES: Record<StopReason, string> = {
  "unknown-statement": "a statement could change settings in a way Lando can't see",
  "session-change": "a statement changes the SQL mode or character set in a way Lando can't follow",
  "unknown-charset": "a statement switches to a character set Lando can't read quotes in",
  "ambiguous-quote": "the client and the server could disagree about where a quote or comment ends",
  "dollar-quote": "MySQL could read a dollar sign as the start of a quoted string",
  "client-command": "the dump has a command for the database client that Lando doesn't follow",
  "statement-too-large": "a statement is too long for Lando to check",
};

/**
 * Reports each replaced collation, and where Lando stopped changing the dump, before anything loads,
 * so both are known even if the load fails.
 */
export const warnAboutDump = Effect.fnUntraced(function* (
  publish: SqlPublisher,
  service: string,
  {
    adjustments,
    stopped,
  }: { readonly adjustments: ReadonlyArray<DumpAdjustment>; readonly stopped: Stopped | undefined },
) {
  for (const adjustment of adjustments) {
    if (adjustment.kind !== "collation") continue;
    const { from, to, basis, count } = adjustment;
    yield* publish(
      commandWarningEvent(
        {
          message: `The ${service} database doesn't have collation ${from}, so the dump loads with ${to} instead. Some text can sort or compare differently.`,
          code: "LANDO_DUMP_COLLATION_REPLACED",
          remediation:
            basis === "alias"
              ? "MariaDB maps one of these names to the other, so most text sorts and matches as before. If your app depends on exact sorting or on unique text columns, check them."
              : "This is the closest collation the server has. Check sorting and unique keys on text columns, or import into a database that has the original collation.",
          context: { service, from, to, basis, count: String(count) },
        },
        yield* DateTime.now,
      ),
    ).pipe(Effect.catch(() => Effect.logWarning("Could not publish a collation replacement warning.")));
  }
  if (stopped === undefined) return;
  const { reason, byte } = stopped;
  yield* publish(
    commandWarningEvent(
      {
        message: `Lando stopped adjusting the dump for ${service} at byte ${byte}, where ${STOP_CLAUSES[reason]}. The rest goes to the server as written.`,
        code: "LANDO_DUMP_ADJUSTMENTS_STOPPED",
        remediation:
          "Nothing to do if the load succeeds. If it fails on a DEFINER clause, a replication statement, a collation, or a SQL mode after that byte, fix it in the dump. Then restore the snapshot the failure names, if any, and load the dump with lando db:import.",
        context: { service, reason, byte: String(byte) },
      },
      yield* DateTime.now,
    ),
  ).pipe(Effect.catch(() => Effect.logWarning("Could not publish a stopped dump adjustment warning.")));
});
