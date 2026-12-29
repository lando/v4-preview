import { SqlRecoveryUnavailableError } from "@lando/sdk/errors";
import { runProbe } from "@lando/sdk/probe";
import { type Cause, Duration, Effect, Exit, Fiber, Queue, Stream } from "effect";
import {
  type SqliteHelperContext,
  type SqliteHelperDeps,
  requireSqliteDatabaseHeader,
  runSqliteHelper,
  sqliteScratchFile,
} from "./sqlite-helper.ts";
import {
  requireSqliteIntegrity,
  sqliteCompletionReceiptSql,
  sqliteIntegritySql,
} from "./sqlite-integrity.ts";
import { sqliteMutationPrelude, sqliteResetSql } from "./sqlite-mutation-control.ts";
import type { SqlFileTarget } from "./target.ts";

type MutationSession = {
  readonly sqlite: SqliteHelperDeps;
  readonly target: SqlFileTarget;
  readonly helper: SqliteHelperContext;
  readonly captureRecovery: boolean;
  readonly holdThroughScope?: true;
};

/** Acquires one exclusive SQLite connection; checkpoint restores retain it through scope cleanup. */
export const lockSqliteMutation = Effect.fn("Sql.lockSqliteMutation")(function* ({
  sqlite,
  target,
  helper,
  captureRecovery,
  holdThroughScope,
}: MutationSession) {
  const refuse = (message: string, reason: string, remediation: string) =>
    new SqlRecoveryUnavailableError({ message, service: target.name, reason, remediation });
  const backup = captureRecovery ? sqliteScratchFile(helper, ".sqlite") : undefined;
  const version = sqliteScratchFile(helper, ".version");
  const ready = sqliteScratchFile(helper, ".ready");
  const completed = sqliteScratchFile(helper, ".completed");
  const settled = sqliteScratchFile(helper, ".settled");
  const input = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  yield* Effect.addFinalizer(() => Queue.end(input));
  const send = (text: string) => Queue.offer(input, new TextEncoder().encode(text));
  yield* send(sqliteMutationPrelude(backup?.target, version.target, ready.target));
  const runner = yield* Effect.forkScoped(
    runSqliteHelper(sqlite, target, helper, ["sqlite3", "-bail", "-ifexists", helper.dbPath], {
      stdinStream: Stream.toAsyncIterable(Stream.fromQueue(input)),
    }),
  );
  const waitForFile = (
    phase: "startup" | "capture" | "complete",
    path: string,
    failure: SqlRecoveryUnavailableError,
  ) =>
    runProbe(
      {
        id: `sqlite-${phase}:${target.name}`,
        policy: {
          delay: Duration.millis(50),
          // Once locked, data-dependent waits are bounded by runner exit or scope cancellation.
          ...(phase === "startup"
            ? { maxAttempts: 600, timeout: Duration.seconds(30) }
            : { maxAttempts: Number.MAX_SAFE_INTEGER }),
        },
        classify: { success: (observed) => (observed === true ? "green" : "red"), failure: () => "red" },
      },
      Effect.promise(() => Bun.file(path).exists()),
    ).pipe(Effect.flatMap(({ outcome }) => (outcome === "green" ? Effect.void : Effect.fail(failure))));
  const failOnExit = (failure: SqlRecoveryUnavailableError) =>
    Fiber.join(runner).pipe(Effect.andThen(Effect.fail(failure)));
  const exited = failOnExit(
    refuse(
      "SQLite helper exited before the restore scope finished.",
      "The exclusive database connection closed unexpectedly.",
      "Check database state before retrying.",
    ),
  );
  yield* Effect.raceFirst(
    // The prelude opens the version output under the exclusive lock, before starting the backup.
    waitForFile(
      "startup",
      version.host,
      refuse(
        `Cannot establish exclusive SQLite recovery for ${target.name}.`,
        "The helper did not finish lock acquisition before the deadline.",
        "Close SQLite clients and check helper permissions and disk space, then retry. --yes and --force cannot bypass this check.",
      ),
    ),
    failOnExit(
      refuse(
        "SQLite helper exited before acquiring the exclusive lock.",
        "No lock handshake was received.",
        "Inspect the helper error and retry.",
      ),
    ),
  );
  if (backup !== undefined) {
    const captureError = refuse(
      "SQLite recovery capture did not complete.",
      "The helper did not acknowledge the recovery backup.",
      "Check helper permissions and disk space, then retry.",
    );
    yield* Effect.raceFirst(
      waitForFile("capture", ready.host, captureError).pipe(
        Effect.andThen(
          requireSqliteDatabaseHeader(backup.host, target.name, "SQLite recovery capture is invalid."),
        ),
        Effect.andThen(requireSqliteIntegrity(sqlite, target, helper, backup.target)),
      ),
      failOnExit(captureError),
    );
  }
  return {
    exited,
    backup:
      backup === undefined
        ? undefined
        : {
            host: backup.host,
            version: Effect.tryPromise({
              try: async () => (await Bun.file(version.host).text()).trim(),
              catch: (cause) =>
                refuse("Cannot read SQLite version.", String(cause), "Check snapshot scratch permissions."),
            }),
          },
    commit: Effect.fnUntraced(function* (id: string, source?: string, onCommit?: () => void) {
      // Dot-command arguments are generated scratch paths, never authored database names.
      const sql =
        source === undefined
          ? sqliteResetSql(sqliteScratchFile(helper, ".reset.sql").target)
          : `.restore ${JSON.stringify(source)}\n`;
      const receiptError = refuse(
        "SQLite mutation did not produce its completion receipt.",
        "The helper did not acknowledge the final SQL statements.",
        "Check database state before retrying.",
      );
      const receiptFile = Bun.file(completed.host);
      const acknowledge = Effect.gen(function* () {
        const receipt = yield* Effect.tryPromise({
          try: () => receiptFile.text(),
          catch: (cause) =>
            refuse(
              "Cannot verify SQLite mutation completion.",
              String(cause),
              "Check database state before retrying.",
            ),
        });
        if (holdThroughScope === true ? receipt !== `${id}\n` : receipt.trim() !== id)
          return yield* receiptError;
        onCommit?.();
      });
      const completion = `${sql}\n${sqliteIntegritySql}\n.output ${JSON.stringify(completed.target)}\n${sqliteCompletionReceiptSql(`'${id.replaceAll("'", "''")}'`)}\n.output stdout\n`;
      if (holdThroughScope === true) {
        // Open the settlement marker only after closing the receipt, even when no success was recorded.
        return yield* send(
          `${completion}.output ${JSON.stringify(settled.target)}\n.print settled\n.output stdout\n`,
        ).pipe(
          Effect.andThen(
            Effect.raceFirst(waitForFile("complete", settled.host, receiptError), failOnExit(receiptError)),
          ),
          // Cancellation or helper exit can win the wait after a valid receipt was written.
          // Report that commit without turning an interrupted, unproven write into a receipt error.
          Effect.onExit((exit) => (Exit.isSuccess(exit) ? acknowledge : Effect.ignore(acknowledge))),
        );
      }
      yield* send(`${completion}.quit\n`);
      yield* Queue.end(input);
      yield* Fiber.join(runner);
      yield* acknowledge;
    }),
  };
});
