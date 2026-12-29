import { escapeDiagnosticText } from "@lando/sdk/renderer";
import type {
  AppCheckpointInfo,
  AppCheckpointListResult,
  AppCheckpointRemovalResult,
  AppCheckpointRestoreResult,
} from "@lando/sdk/schema";
import { DateTime } from "effect";
import type { DiagnosticReport, RedactComponent } from "../diagnostic-report";

const scopes = {
  "all-eligible": "all eligible stores",
  explicit: "explicit selection",
  checkpoint: "all stores in the restored checkpoint",
  filtered: "filtered restore",
};

const checkpointLine = (
  checkpoint: AppCheckpointListResult["checkpoints"][number],
  show: RedactComponent,
) => {
  const { id, createdAt, label, git, members, recoveryReason, selection, archiveBytes, note, restoreIssue } =
    checkpoint;
  const stores = members.map(({ service, store }) => `${show(service)}/${show(store)}`).join(", ");
  const tag = label === undefined ? "" : ` (${show(label)})`;
  const scope = selection === undefined ? "selection unknown" : scopes[selection];
  const size = archiveBytes === undefined ? "unknown" : `${archiveBytes} bytes`;
  const revision =
    git === undefined
      ? ""
      : `  Git: ${git.branch === undefined ? "" : `${show(git.branch)} `}${show(git.head)}${git.dirty ? " (dirty)" : ""}\n`;
  return (
    `${show(id)}${tag}  ${DateTime.formatIso(createdAt)}  ${recoveryReason}  ${scope}\n` +
    `  Stores: ${stores}\n  Archive size: ${size}\n` +
    (note === undefined ? "" : `  Note: ${show(note)}\n`) +
    revision +
    (restoreIssue === undefined ? "" : `  Full restore warning: ${show(restoreIssue.message)}\n`)
  );
};

export const renderCheckpointCreated = (result: AppCheckpointInfo): DiagnosticReport => ({
  _tag: "DiagnosticReport",
  compose: (redact) =>
    `Created checkpoint ${checkpointLine(result, (value) => escapeDiagnosticText(redact(value)))}`,
});

export const renderCheckpointList = ({ checkpoints }: AppCheckpointListResult): DiagnosticReport => ({
  _tag: "DiagnosticReport",
  compose: (redact) => {
    if (checkpoints.length === 0) return "No checkpoints for this app.\n";
    const show = (value: string) => escapeDiagnosticText(redact(value));
    const entries = checkpoints.map((row) => checkpointLine(row, show)).join("");
    return `${entries}Listing does not verify snapshots or the live app. Restore checks both before changing data.\n`;
  },
});

export const renderCheckpointRestore = ({
  checkpoint,
  recovery,
  restored,
  undoCommand,
}: AppCheckpointRestoreResult): DiagnosticReport => ({
  _tag: "DiagnosticReport",
  compose: (redact) => {
    const show = (value: string) => escapeDiagnosticText(redact(value));
    return (
      `Restored checkpoint ${show(checkpoint.id)}: ${restored.map(show).join(", ")}\n` +
      (recovery === undefined ? "" : `Recovery checkpoint: ${show(recovery.id)}\n`) +
      (undoCommand === undefined ? "" : `Undo: ${show(undoCommand)}\n`)
    );
  },
});

export const renderCheckpointRemoval = ({ removed }: AppCheckpointRemovalResult): DiagnosticReport => ({
  _tag: "DiagnosticReport",
  compose: (redact) =>
    removed.length === 0
      ? "No checkpoints removed.\n"
      : removed.map((id) => `Removed checkpoint ${escapeDiagnosticText(redact(id))}\n`).join(""),
});
