import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { mapFailures } from "@lando/sdk/command-result";
import { SqlCommandFailedError, SqlRecoveryUnavailableError } from "@lando/sdk/errors";
import type { SnapshotInfo } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { stageSqliteCheckpoint } from "./checkpoint-sqlite-payload.ts";
import { checkpointSqlFailure } from "./checkpoint-target.ts";
import { type SqliteHelperContext, runSqliteHelper } from "./sqlite-helper.ts";
import { lockSqliteMutation } from "./sqlite-mutation-session.ts";
import type { SqliteSnapshotDeps } from "./sqlite-snapshot.ts";
import type { SqlFileTarget } from "./target.ts";

// A writer may use a shared directory but must not create a directory the checkout
// owner cannot clean up. Compare uids as seen in the writer's namespace.
const sqliteFreshDestination = `
parent=\${1%/*}
[ -n "$parent" ] || parent=/
path=$parent
while [ "$path" != / ]; do
  [ ! -L "$path" ] || exit 73
  path=\${path%/*}
  [ -n "$path" ] || path=/
done
path=$parent
while [ ! -e "$path" ]; do
  path=\${path%/*}
  [ -n "$path" ] || path=/
done
[ -d "$path" ] && [ -w "$path" ] && [ -x "$path" ] || exit 74
if [ "$path" != "$parent" ]; then
  [ "$(stat -c %u "$2")" -eq "\${3%:*}" ] || exit 75
  mkdir -p "$parent"
fi
cd -P "$parent"
[ "$(pwd -P)" = "$parent" ]
name=./\${1##*/}
for file in "$name" "$name-wal" "$name-shm" "$name-journal"; do
  [ ! -e "$file" ] && [ ! -L "$file" ] || exit 73
done
`;

export const lockFreshSqliteCheckpoint = Effect.fn("Sql.lockFreshSqliteCheckpoint")(function* (input: {
  readonly deps: SqliteSnapshotDeps;
  readonly helper: SqliteHelperContext;
  readonly target: SqlFileTarget;
  readonly snapshot: SnapshotInfo;
}) {
  const { deps, helper, target } = input;
  const payload = yield* stageSqliteCheckpoint(input);
  const directory = posix.join(posix.dirname(helper.dbPath), `.lando-sqlite-stage-${randomUUID()}`);
  const staged = posix.join(directory, "data.sqlite");
  const alias = posix.join(directory, "probe.sqlite");
  const run = (command: readonly string[], captureStdout = false) =>
    runSqliteHelper(deps, target, helper, command, { captureStdout });
  // sqliteContainerPath appends the declared relative path to the direct app bind.
  const checkout = helper.dbPath.slice(0, -target.path.length);
  const atDestination = (command: "sqlite-stage" | "sqlite-publish-locked") =>
    run([
      "sh",
      "-eu",
      "-c",
      sqliteFreshDestination + (command === "sqlite-stage" ? 'mkdir -m 700 "$4"' : 'ln -T "$4" "$name"'),
      command,
      helper.dbPath,
      checkout,
      helper.user,
      command === "sqlite-stage" ? directory : staged,
    ]).pipe(
      Effect.asVoid,
      mapFailures((cause) => {
        if (cause.exitCode !== 74 && cause.exitCode !== 75) return checkpointSqlFailure(target.name, cause);
        return new SqlRecoveryUnavailableError({
          message: `Cannot create SQLite file ${target.path}.`,
          service: target.name,
          reason:
            cause.exitCode === 74
              ? `The SQLite writer ${helper.user} cannot write to or traverse the destination directory.`
              : `Creating directories as ${helper.user} would leave them owned by a different user than the checkout.`,
          remediation:
            "Use a project user mapped to the checkout owner, or an existing directory writable and searchable by the service user.",
          cause,
        });
      }),
    );
  yield* Effect.acquireRelease(atDestination("sqlite-stage"), () =>
    run(["sh", "-eu", "-c", 'rm -f "$1" "$2"; rmdir "$3"', "sqlite-discard", alias, staged, directory]).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not remove the staged SQLite checkpoint file.", cause),
      ),
    ),
  );
  yield* run(["cp", payload, staged]);
  yield* run(["chmod", "0600", staged]);
  // Keep the staged inode in rollback-journal mode. No process may write to its alternate name.
  const checked = yield* run(
    [
      "sqlite3",
      "-bail",
      "-ifexists",
      staged,
      "PRAGMA main.journal_mode=DELETE;",
      "PRAGMA main.integrity_check;",
    ],
    true,
  );
  if (checked.stdout.trim() !== "delete\nok")
    return yield* new SqlRecoveryUnavailableError({
      message: `Cannot stage a locked SQLite restore for ${target.path}.`,
      service: target.name,
      reason: "The staged database did not pass integrity validation in rollback-journal mode.",
      remediation:
        "Restore this SQLite file separately with `lando db:restore`, then retry the checkpoint restore.",
    });
  yield* run(["sync", staged]);
  yield* run(["ln", "-T", staged, alias]);
  const mutation = yield* lockSqliteMutation({
    sqlite: deps,
    target,
    helper: { ...helper, dbPath: staged },
    captureRecovery: false,
    holdThroughScope: true,
  });
  const probe = yield* run([
    "sqlite3",
    "-bail",
    "-readonly",
    "-ifexists",
    alias,
    ".timeout 0",
    "SELECT count(*) FROM sqlite_schema;",
  ]).pipe(Effect.result);
  if (
    Result.isSuccess(probe) ||
    !(probe.failure instanceof SqlCommandFailedError) ||
    !/\bdatabase is locked\b/iu.test(probe.failure.stderrTail ?? "")
  )
    return yield* new SqlRecoveryUnavailableError({
      message: `Cannot prove exclusive SQLite publication for ${target.path}.`,
      service: target.name,
      reason: "A separate SQLite process did not report that the hard-linked database was locked.",
      remediation:
        "Restore this SQLite file separately with `lando db:restore`, then retry the checkpoint restore.",
      ...(Result.isFailure(probe) ? { cause: probe.failure } : {}),
    });
  return {
    mutation,
    // The stage name must remain until the scoped connection to that inode is closed.
    publish: atDestination("sqlite-publish-locked"),
  };
});
