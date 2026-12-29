import type { SnapshotInfo } from "@lando/sdk/schema";
import { Effect } from "effect";
import { type SqliteHelperContext, requireSqliteDatabaseHeader, sqliteScratchFile } from "./sqlite-helper.ts";
import { requireSqliteIntegrity } from "./sqlite-integrity.ts";
import type { SqliteSnapshotDeps } from "./sqlite-snapshot.ts";
import { copySqliteSnapshotArchive, extractSqliteSnapshotArchiveToFile } from "./sqlite-snapshot-transfer.ts";
import type { SqlFileTarget } from "./target.ts";

type CheckpointPayload = {
  readonly deps: SqliteSnapshotDeps;
  readonly helper: SqliteHelperContext;
  readonly target: SqlFileTarget;
  readonly snapshot: SnapshotInfo;
};

export const stageSqliteCheckpoint = Effect.fn("Sql.stageSqliteCheckpoint")(function* (
  input: CheckpointPayload,
) {
  const { deps, helper, target, snapshot } = input;
  const archive = sqliteScratchFile(helper, ".archive");
  const payload = sqliteScratchFile(helper, ".sqlite");
  const format = yield* copySqliteSnapshotArchive(deps, snapshot, archive.host, target.name);
  yield* extractSqliteSnapshotArchiveToFile({ path: archive.host, format }, payload.host, target.name);
  yield* requireSqliteDatabaseHeader(payload.host, target.name, "Restore payload is not a SQLite database.");
  return payload.target;
});

export const stageVerifiedSqliteCheckpoint = Effect.fnUntraced(function* (input: CheckpointPayload) {
  const payload = yield* stageSqliteCheckpoint(input);
  yield* requireSqliteIntegrity(input.deps, input.target, input.helper, payload);
  return payload;
});
