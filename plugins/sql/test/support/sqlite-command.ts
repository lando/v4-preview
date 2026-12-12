import { Effect } from "effect";
import { resolveDumpStdio } from "../../src/command-input.ts";
import { bindDbCommandPaths } from "../../src/command-paths.ts";
import type { DbCommandInput, SqlCommandDeps } from "../../src/command-types.ts";
import { executeSqliteCommand as executeBoundSqliteCommand } from "../../src/sqlite-execute.ts";
import type { SqlFileTarget } from "../../src/target.ts";

/** Exercise a specific SQLite target with the same input binding as the command dispatcher. */
export const executeSqliteCommand = Effect.fnUntraced(function* (
  deps: SqlCommandDeps,
  input: DbCommandInput,
  target: SqlFileTarget,
) {
  const stdio = yield* resolveDumpStdio(input);
  const bound = yield* bindDbCommandPaths(deps, input, target, stdio);
  return yield* executeBoundSqliteCommand(deps, bound, target);
});
