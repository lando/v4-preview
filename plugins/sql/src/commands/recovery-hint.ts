import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import { Renderer } from "@lando/sdk/services";
import {
  type UiDocument,
  type UiKvItem,
  type UiListItem,
  formatPlainUiDocument,
  uiVerdict,
} from "@lando/sdk/ui";
import { Effect } from "effect";

import type { DbCommandResult, DumpAdjustment } from "../schemas.ts";

const counted = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

const adjustmentNote = (adjustment: DumpAdjustment): string => {
  const { count } = adjustment;
  switch (adjustment.kind) {
    case "sandbox-line":
      return "Removed the MariaDB sandbox line; the client refuses client commands through its own option instead.";
    case "definer":
      return `Removed ${counted(count, "DEFINER clause", "DEFINER clauses")}; the affected objects belong to the database user Lando imports as.`;
    case "replication":
      return `Removed ${counted(count, "replication statement", "replication statements")} (SQL_LOG_BIN, GTID_PURGED) that need administrator rights.`;
    case "database-name":
      return `Removed the source database's name from ${counted(count, "ALTER DATABASE statement", "ALTER DATABASE statements")}, which then set the default collation of the database you load into.`;
    case "collation":
      return `Changed collation ${adjustment.from} to ${adjustment.to} in ${counted(count, "place", "places")}; some text can sort or compare differently.`;
    case "sql-mode":
      return `Removed SQL mode ${adjustment.mode} in ${counted(count, "place", "places")}; this database doesn't have it, and the dump doesn't need it.`;
  }
};

/**
 * Names the snapshot a restore used, the undo point an import, reset, or restore saved, and what
 * Lando changed in an imported or seeded dump.
 */
export const buildRecoveryHintDocument = (result: DbCommandResult): UiDocument | undefined => {
  const adjustments = result.dumpAdjustments ?? [];
  if (
    result.snapshotId === undefined &&
    result.recoverySnapshotId === undefined &&
    result.nextStep === undefined &&
    adjustments.length === 0
  ) {
    return undefined;
  }
  const kv: UiKvItem[] = [{ label: "Service", value: result.service }];
  if (result.recoverySnapshotId !== undefined) {
    kv.push({ label: "Recovery snapshot", value: result.recoverySnapshotId });
  }
  const notes: UiListItem[] = [];
  if (result.snapshotId !== undefined && result.databaseLeftStopped === true) {
    notes.push({ text: "The database was left stopped.", tone: "warn" });
  }
  if (result.recoverySnapshotId !== undefined && result.undoPrerequisite !== undefined) {
    notes.push({
      text: "Its data series is unverified. Before undoing this restore, independently verify the snapshot's data series and pin that series in the Landofile.",
      tone: "warn",
    });
  }
  for (const adjustment of adjustments) notes.push(adjustmentNote(adjustment));
  if (result.nextStep !== undefined) {
    notes.push(result.nextStep);
  }
  const nextSteps =
    result.recoverySnapshotId !== undefined && result.undoPrerequisite === undefined
      ? [`lando db:restore ${result.recoverySnapshotId} --service ${result.service} --yes`]
      : [];
  const title =
    result.snapshotId !== undefined
      ? `Restored snapshot ${result.snapshotId}`
      : result.recoverySnapshotId !== undefined
        ? `Saved recovery snapshot ${result.recoverySnapshotId}`
        : result.seedStatus === "seeded"
          ? `Seeded ${result.service}`
          : `Database updated · ${result.service}`;
  return uiVerdict({
    title,
    tone: result.undoPrerequisite !== undefined || result.databaseLeftStopped === true ? "warn" : "ok",
    ...(result.restoredSeries === undefined ? {} : { subtitle: `data series ${result.restoredSeries}` }),
    kv,
    ...(notes.length === 0 ? {} : { notes }),
    ...(nextSteps.length === 0 ? {} : { nextSteps }),
  });
};

export const renderRecoveryHint = (result: DbCommandResult): string => {
  const doc = buildRecoveryHintDocument(result);
  return doc === undefined ? "" : formatPlainUiDocument(doc);
};

export const render: NonNullable<ExecutableCommandSpec<DbCommandResult>["render"]> = ({ result }) => {
  const doc = buildRecoveryHintDocument(result);
  return doc === undefined
    ? Effect.void
    : Renderer.pipe(Effect.flatMap((renderer) => renderer.output.document(doc)));
};
