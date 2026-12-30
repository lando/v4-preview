# Native SQL surface

Inventory of the reference `@lando/sql` plugin (`plugins/sql`) before any native
code. Native lives in this package and talks to the database through the
provider `open_exec` stream. It never buffers a dump in memory. Credentials stay
in the service environment, never on argv, in logs, or in error payloads.

Sources: `plugins/sql/src/index.ts`, `plugins/sql/src/commands/*.ts`,
`plugins/sql/src/schemas.ts`, `plugins/sql/src/command-failure.ts`,
`plugins/sql/src/command-runtime.ts`, `core/src/cli/command-stdio.ts`,
`docs/guides/tooling/db-import-export.mdx`, `docs/guides/tooling/db-creds-apply.mdx`.

Destructive commands (`when-needed`) take a typed approval intent (`--yes` /
CLI confirmation) and return it to the CLI. Partial restore is reported as
partial. Cancel must leave no half-written file at the target name (write a
temp beside it, rename on success, unlink the temp on failure or cancel).

## Commands the reference registers

| id | summary | destructive | MCP |
| --- | --- | --- | --- |
| `db:export` | Export a dump from a service | when-needed | `--allow` |
| `db:import` | Import a dump into a service | when-needed | `--allow` |
| `db:snapshot` | Create a named snapshot | no | `--allow` |
| `db:snapshots` | List snapshots and recovery points | no | default allow |
| `db:snapshots:prune` | Preview or apply snapshot retention | when-needed | `--allow` |
| `db:restore` | Restore a service from a snapshot | when-needed | `--allow` |
| `db:reset` | Empty a database service | when-needed | `--allow` |
| `db:creds:apply` | Preview or repair running-service credentials | acknowledgeWith `yes` | CLI only |
| `db:seed` | Seed a fresh database from dump, snapshot, or running app | no (import path still confirms when data exists) | `--allow` |

There is no `db:creds` command. Credential repair is `db:creds:apply`.

Bootstrap for every command: `app`. Namespace: `db`. `db:export` / `db:import` /
`db:reset` / `db:seed` stream live.

## Flags and args

Shared: `--service <name>` selects the database when the app has more than one.
Omitted when a single database service exists. Destructive apply uses `--yes`.

### `db:export`

- flags: `--service`, `--compression-level` (integer; gzip 0–9 or zstd 1–22), `--compression` (`gzip` \| `zstd`, stdout only)
- args: `file` (optional; `-` is stdout). Suffix `.gz` / `.zst` picks host compression. SQLite: `.sqlite`, `.sqlite3`, `.db`, `.db3` copies the file. Default name `<service>.sql.gz`.

### `db:import`

- flags: `--service`, `--yes`
- args: `file` required; `-` is stdin.

### `db:snapshot`

- flags: `--service`, `--label`, `--compression` (`gzip` \| `zstd` \| `none`; archives default zstd)

### `db:snapshots`

- flags: `--service`, `--from-app`, `--from-path`

### `db:snapshots:prune`

- flags: `--service`, `--from-app`, `--from-path`, `--keep-latest` (non-negative integer, default from snapshot retention), `--recovery` (bool), `--preview` (bool), `--yes`

### `db:restore`

- flags: `--service`, `--any-series` (bool, default false), `--yes`
- args: `snapshot` required (id or label)

### `db:reset`

- flags: `--service`, `--yes`

### `db:creds:apply`

- flags: `--service`, `--yes`, `--admin-user`
- args: `adminPasswordSource` optional `-` (stdin). Pipe the current administrator password; omit `-` for a masked prompt. Never put the password on argv.

### `db:seed`

- flags: `--service`, `--snapshot`, `--from-app`, `--from-path`, `--from-service`, `--yes` when the target already has data
- args: `file` optional; `-` is stdin

## Result fields

`DbCommandResult` (`plugins/sql/src/schemas.ts`):

- `service` (required)
- `family?`
- `file?`
- `format?`: `sql` \| `sqlite`
- `snapshotId?`
- `nextStep?`
- `restoredSeries?`
- `databaseLeftStopped?`
- `startCommands?`
- `undoPrerequisite?`: `{ verified: false, step: "verify-data-series" }` or `{ verified: true, step: "select-data-series", series, command? }`
- `recoverySnapshotId?`
- `recoveryPath?`
- `recoverySkipped?`: `"database-missing"`
- `snapshots?`
- `restoreMatch?`: `"version-series"` \| `"image"`
- `pruneCandidates?`
- `prunedSnapshotIds?`
- `retentionApplied?`
- `seedStatus?`: `"seeded"`
- `accelerated?`
- `sizeBytes?`
- `dumpAdjustments?`: `sandbox-line` \| `definer` \| `replication` \| `database-name` (with `count`); `collation` (`from`, `to`, `basis`: `alias` \| `approximation`, `count`); `sql-mode` (`mode`, `count`)
- `steps`: `{ id, label, target, destructive }[]`

`db:snapshots` returns the subset `DbSnapshotsResult`: `service`, `family`, `snapshots`, `restoreMatch`, `steps`.

`db:creds:apply` returns `DatabaseCredentialConvergenceResult` (`outcome`: `already-matched` \| `planned` \| applied; `service`; `changedMembers`; `databaseCreation?`; `adminAdoption?`; `next?`).

## Tagged errors

Machine `_tag` values the SQL surface uses (SDK errors plus command-input):

- `SqlCommandFailedError` — client/dump tool failed; stderr tail redacted
- `SqlDumpIncompatibleError` — dump cannot load on this server (collation, SQL mode, series)
- `SqlDumpIncompleteError` — truncated dump (missing dump-complete marker, empty dump)
- `SqlRecoveryUnavailableError` — snapshot/recovery store or SQLite mount unusable
- `SqlRecoveryOperationError` — recovery snapshot create/restore failed
- `DataTransferError` — host/exec stream I/O (`operation`: `read` \| `write` \| `execStream`; `reason` may be `exit`)
- `FileIoError` — host path I/O
- `CommandInputValidationError` — bad flags/args (including `--compression-level`, `--keep-latest`)
- `CommandStdioError` — stdout/stdin not a pipe when `-` requested (`core/src/cli/command-stdio.ts`)
- `CommandConfirmationError` — destructive command without `--yes` / typed approval
- `PlanReplanRequiredError` — running plan drifted; start/rebuild before dump
- `VerifiedStreamError` — dump verification stream failed (wrapped as `DataTransferError`)

Export of MySQL/MariaDB routines the app user cannot `SHOW CREATE` is a
`DataTransferError` with a specific remediation (do not leak the routine body).

## Streaming and files

- Dump bytes come from `open_exec` stdout as a stream. Do not collect the dump into a `Vec`/`Buffer`.
- File export: write `<name>.tmp-<id>` in the destination directory, fsync, rename to `<name>` on success. On cancel or failure, unlink the temp. Never leave a partial file at the user-facing name.
- Stdout export (`-`): stream through; completeness cannot rewind. Exit status is the proof.
- Import: stream into the client stdin. Postgres stops at the first SQL error and reports partial work; attach the recovery snapshot id.
- Restore is destructive: ownership check, then a typed approval intent, then replace. Report partial restore as partial. `--any-series` skips version match only; ownership and volume checks still apply.

## Families

Server dumps: postgres (`pg_dump` / `psql`), mysql and mariadb (`mysqldump`/`mariadb-dump` and clients), mongodb (`mongodump` archive), mssql (`BACKUP`/`RESTORE` `.bak`). SQLite is a host file copy, not `open_exec`.
