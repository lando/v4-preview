import { SnapshotId, SnapshotInfo } from "@lando/sdk/schema";
import { Schema } from "effect";

export const DbCommandStep = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  target: Schema.String,
  destructive: Schema.Boolean,
});
export type DbCommandStep = typeof DbCommandStep.Type;

/** A change Lando made to a dump's plaintext on its way to the client, with how often it applied. */
export const DumpAdjustment = Schema.Union([
  Schema.Struct({
    kind: Schema.Literals(["sandbox-line", "definer", "replication", "database-name"]),
    count: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
  Schema.Struct({
    kind: Schema.Literal("collation"),
    from: Schema.String,
    to: Schema.String,
    /** `alias`: MariaDB maps one name to the other. `approximation`: the closest one the server has. Some text can sort or compare differently either way. */
    basis: Schema.Literals(["alias", "approximation"]),
    count: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
  Schema.Struct({
    kind: Schema.Literal("sql-mode"),
    /** A mode taken out of the lists the dump sets, because the server lacks it and nothing depends on it. */
    mode: Schema.String,
    count: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
]);
export type DumpAdjustment = typeof DumpAdjustment.Type;

export const UndoPrerequisite = Schema.Union([
  Schema.Struct({
    verified: Schema.Literal(false),
    step: Schema.Literal("verify-data-series"),
  }),
  Schema.Struct({
    verified: Schema.Literal(true),
    step: Schema.Literal("select-data-series"),
    series: Schema.String,
    command: Schema.optionalKey(Schema.String).annotate({
      description: "Selects that series. Absent when a Dockerfile decides it, which the user has to edit.",
    }),
  }),
]);
export type UndoPrerequisite = typeof UndoPrerequisite.Type;

export const DbCommandResult = Schema.Struct({
  service: Schema.String,
  family: Schema.optionalKey(Schema.String),
  file: Schema.optionalKey(Schema.String),
  format: Schema.optionalKey(Schema.Literals(["sql", "sqlite"])),
  snapshotId: Schema.optionalKey(Schema.String),
  nextStep: Schema.optionalKey(Schema.String),
  restoredSeries: Schema.optionalKey(Schema.String),
  databaseLeftStopped: Schema.optionalKey(Schema.Boolean),
  startCommands: Schema.optionalKey(Schema.Array(Schema.String)),
  undoPrerequisite: Schema.optionalKey(UndoPrerequisite),
  recoverySnapshotId: Schema.optionalKey(Schema.String),
  recoveryPath: Schema.optionalKey(Schema.String),
  recoverySkipped: Schema.optionalKey(Schema.Literal("database-missing")),
  snapshots: Schema.optionalKey(Schema.Array(SnapshotInfo)),
  restoreMatch: Schema.optionalKey(Schema.Literals(["version-series", "image"])).annotate({
    description:
      "What a listed snapshot must share with the service to restore into it. Absent when another app's snapshots are listed.",
  }),
  pruneCandidates: Schema.optionalKey(Schema.Array(SnapshotId)),
  prunedSnapshotIds: Schema.optionalKey(Schema.Array(SnapshotId)),
  retentionApplied: Schema.optionalKey(Schema.Boolean),
  seedStatus: Schema.optionalKey(Schema.Literal("seeded")),
  accelerated: Schema.optionalKey(Schema.Boolean),
  sizeBytes: Schema.optionalKey(Schema.Number),
  dumpAdjustments: Schema.optionalKey(Schema.Array(DumpAdjustment)),
  steps: Schema.Array(DbCommandStep),
});
export type DbCommandResult = typeof DbCommandResult.Type;

/** What listing snapshots returns: the fields of `DbCommandResult` that apply to it. */
export const DbSnapshotsResult = Schema.Struct({
  service: DbCommandResult.fields.service,
  family: DbCommandResult.fields.family,
  snapshots: DbCommandResult.fields.snapshots,
  restoreMatch: DbCommandResult.fields.restoreMatch,
  steps: DbCommandResult.fields.steps,
});
export type DbSnapshotsResult = typeof DbSnapshotsResult.Type;
