import { mapFailures } from "@lando/sdk/command-result";
import { SqlRecoveryUnavailableError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { checkpointSqlFailure } from "./checkpoint-target.ts";
import { type SqliteHelperContext, type SqliteHelperDeps, runSqliteHelper } from "./sqlite-helper.ts";
import type { SqlFileTarget } from "./target.ts";

const commands = {
  "sqlite-stage": 'mkdir -m 700 "$4"',
  "sqlite-publish-locked": 'ln -T "$4" "$name"',
  "sqlite-publish": 'ln -T "$stage" "$name"',
};

const stageSeed = `
stage=$(mktemp .lando-sqlite-XXXXXX)
trap 'rm -f "$stage"' EXIT
cp "$4" "$stage"
chmod 0600 "$stage"
sync "$stage"
`;

// Check access as the writer, in its user namespace. A different uid may write
// in a shared directory but must not create one the checkout owner cannot clean up.
const freshDestination = (command: "sqlite-fresh" | keyof typeof commands) => `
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
  ${command === "sqlite-fresh" ? "exit 0" : 'mkdir -p "$parent"'}
fi
cd -P "$parent"
[ "$(pwd -P)" = "$parent" ]
${command === "sqlite-publish" ? stageSeed : ""}
name=./\${1##*/}
for file in "$name" "$name-wal" "$name-shm" "$name-journal"; do
  [ ! -e "$file" ] && [ ! -L "$file" ] || exit 73
done
${command === "sqlite-fresh" ? "" : commands[command]}
`;

type FreshDestination = {
  readonly deps: SqliteHelperDeps;
  readonly target: SqlFileTarget;
  readonly helper: SqliteHelperContext;
};

export const runFreshSqlite = (
  { deps, target, helper }: FreshDestination,
  action: "probe" | { readonly command: keyof typeof commands; readonly path: string },
) => {
  // sqliteContainerPath appends the declared relative path to the app bind.
  const checkout = helper.dbPath.slice(0, -target.path.length);
  const command = action === "probe" ? "sqlite-fresh" : action.command;
  return runSqliteHelper(deps, target, helper, [
    "sh",
    "-eu",
    "-c",
    freshDestination(command),
    command,
    helper.dbPath,
    checkout,
    helper.user,
    ...(action === "probe" ? [] : [action.path]),
  ]).pipe(
    Effect.asVoid,
    mapFailures((cause) => {
      const failure = {
        message: `Cannot create SQLite file ${target.path}.`,
        service: target.name,
        cause,
      };
      if (cause.exitCode === 74 || cause.exitCode === 75)
        return new SqlRecoveryUnavailableError({
          ...failure,
          reason:
            cause.exitCode === 74
              ? `The SQLite writer ${helper.user} cannot write to or traverse the destination directory.`
              : `Creating directories as ${helper.user} would leave them owned by a different user than the checkout.`,
          remediation:
            "Use a project user mapped to the checkout owner, or an existing directory writable and searchable by the service user.",
        });
      if (action !== "probe" && cause.exitCode !== 73) return checkpointSqlFailure(target.name, cause);
      return new SqlRecoveryUnavailableError({
        ...failure,
        reason: "The target file or a SQLite journal already exists, or its absence could not be verified.",
        remediation: "Choose a checkout with a fresh declared SQLite path.",
      });
    }),
  );
};
