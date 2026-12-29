import { escapeDiagnosticText } from "@lando/sdk/renderer";
import type { AppWorktreeDestroyResult, AppWorktreeInfo, AppWorktreeListResult } from "@lando/sdk/schema";
import type { DiagnosticReport, RedactComponent } from "../diagnostic-report";
import { renderPlainDestroyAppResult } from "./destroy";

const worktreeLine = (row: AppWorktreeInfo, show: RedactComponent) => {
  const { path, head, branch, main, name, dataName, status, routes, connections } = row;
  const app =
    name === undefined ? "" : `  ${show(name)}${dataName === undefined ? "" : ` (data: ${show(dataName)})`}`;
  return (
    `${show(path)}${main ? " (main)" : ""}  ${show(branch ?? head)}  ${status}${app}\n` +
    (row.provisioning === undefined
      ? ""
      : `  Provisioning: ${row.provisioning.phase}. ${show(row.provisioning.remediation)}\n`) +
    (routes.length === 0 ? "" : `  Routes: ${routes.map(show).join(", ")}\n`) +
    (connections.length === 0 ? "" : `  Connections: ${connections.map(show).join(", ")}\n`)
  );
};

export const renderWorktreeCreated = (result: AppWorktreeInfo): DiagnosticReport => ({
  _tag: "DiagnosticReport",
  compose: (redact) =>
    `Configured worktree ${worktreeLine(result, (value) => escapeDiagnosticText(redact(value)))}`,
});

export const renderWorktreeList = ({ worktrees }: AppWorktreeListResult): DiagnosticReport => ({
  _tag: "DiagnosticReport",
  compose: (redact) =>
    worktrees.length === 0
      ? "No Git worktrees found.\n"
      : worktrees.map((row) => worktreeLine(row, (value) => escapeDiagnosticText(redact(value)))).join(""),
});

export const renderWorktreeDestroyed = (result: AppWorktreeDestroyResult): string =>
  `${renderPlainDestroyAppResult({ ...result, app: escapeDiagnosticText(result.app) })}\n` +
  `${result.removedGitWorktree ? "Removed" : "Kept"} the Git worktree at ${escapeDiagnosticText(result.path)}.`;
