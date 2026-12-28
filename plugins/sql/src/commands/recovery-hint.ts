import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import { Renderer } from "@lando/sdk/services";
import {
  type UiDocument,
  type UiKvItem,
  type UiListItem,
  formatPlainUiDocument,
  uiVerdict,
} from "@lando/sdk/ui";
import { Effect, absurd } from "effect";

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

type UndoGuidance =
  | { readonly kind: "command"; readonly command: string }
  | { readonly kind: "unverified"; readonly note: string };

/** How to reverse the operation. An unverified undo point gets no command to paste. */
const undoGuidance = (result: DbCommandResult): UndoGuidance | undefined => {
  const id = result.recoverySnapshotId;
  if (id === undefined) return undefined;
  const command = `lando db:restore ${id} --service ${result.service} --yes`;
  // The Landofile can select another version than the undo point holds, now or after the start commands.
  // The restore itself then says which version to select, so undoing stays one command.
  const anyVersion = { kind: "command", command: `${command} --any-series` } as const;
  const prerequisite = result.undoPrerequisite;
  if (prerequisite === undefined)
    return (result.startCommands ?? []).length > 1 ? anyVersion : { kind: "command", command };
  switch (prerequisite.step) {
    case "select-data-series":
      return anyVersion;
    case "verify-data-series":
      return {
        kind: "unverified",
        note: `Lando could not confirm which database version recovery snapshot ${id} holds. To undo this restore, check that version yourself, set it in the Landofile, then restore ${id} with \`--any-series\`.`,
      };
    default:
      return absurd(prerequisite);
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
  const stopped = result.databaseLeftStopped === true;
  const startCommands = result.startCommands ?? [];
  const undo = undoGuidance(result);
  const kv: UiKvItem[] = [{ label: "Service", value: result.service }];
  if (result.recoverySnapshotId !== undefined) {
    kv.push({ label: "Recovery snapshot", value: result.recoverySnapshotId });
  }
  const notes: UiListItem[] = [];
  // A rollback ends stopped by design. It needs attention only when Lando cannot say how to start it.
  const attention = undo?.kind === "unverified" || (stopped && startCommands.length === 0);
  if (result.snapshotId !== undefined && stopped)
    notes.push({ text: "The database was left stopped.", ...(attention ? { tone: "warn" as const } : {}) });
  if (undo?.kind === "unverified") notes.push({ text: undo.note, tone: "warn" });
  else if (undo !== undefined && stopped)
    notes.push(`To undo this restore instead, run \`${undo.command}\`.`);
  for (const adjustment of adjustments) notes.push(adjustmentNote(adjustment));
  if (result.nextStep !== undefined && startCommands.length === 0) {
    notes.push(result.nextStep);
  }
  const nextSteps = stopped ? startCommands : undo?.kind === "command" ? [undo.command] : [];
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
    tone: attention ? "warn" : "ok",
    ...(result.restoredSeries === undefined ? {} : { subtitle: `version ${result.restoredSeries} data` }),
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
