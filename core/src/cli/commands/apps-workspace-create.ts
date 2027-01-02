import { relative, sep } from "node:path";
import type { WorkspaceDetails } from "@lando/engine/workspaces/local";
import { shellArg } from "@lando/paths/shell-quote";
import type { ProjectedFailure } from "@lando/sdk/command-result";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import { type WorkspaceAction, WorkspaceReceipt } from "@lando/sdk/schema";
import type { Redactor } from "@lando/sdk/secrets";
import { type UiDocument, uiCode, uiDocument, uiKv, uiText } from "@lando/sdk/ui";
import { Schema } from "effect";
import type { RendererMode } from "../renderer-selection";
import { stateText, visibleActions, workspaceActionCommand } from "./apps-workspace";

export type WorkspaceMutationView = {
  readonly receipt: WorkspaceReceipt;
  readonly details?: WorkspaceDetails;
  readonly projectRoot?: string;
};

type Row = { readonly label: string; readonly value: string };

const valueField = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null && key in value ? Reflect.get(value, key) : undefined;

const actionLabel = (action: WorkspaceAction): string => {
  switch (action.kind) {
    case "inspect":
      return "Inspect:";
    case "resume":
      return "Resume:";
    case "supersede":
      return action.id === "apps:workspace:start" ? "Finish it:" : "Release it:";
  }
};

const warningLines = (receipt: WorkspaceReceipt): readonly string[] =>
  (receipt.warnings ?? []).map((warning) => {
    switch (warning) {
      case "overcommitted":
        return "Workspace claims exceed the host budget; run `lando workspace:list` to see what is running.";
      case "reconcile-failed":
        return "Lando could not verify all workspace states; run `lando workspace:list` to check them again.";
      case "transient-sweep-failed":
        return "Lando could not clean up leftover temporary workspace files.";
      default:
        return `Lando reported a workspace warning: ${warning}.`;
    }
  });

export const formatWorkspaceMutationError = (
  message: string,
  failure: ProjectedFailure,
  redactor: Redactor,
  rendererMode: RendererMode,
): string => {
  const typedReceipt = valueField(valueField(failure.error, "context"), "receipt");
  const receipt =
    failure.workspaceReceipt ?? (Schema.is(WorkspaceReceipt)(typedReceipt) ? typedReceipt : undefined);
  if (rendererMode === "json" || receipt === undefined) return message;
  const workspace = receipt.workspace;
  const render = (text: string) => escapeDiagnosticText(redactor.redactString(text));
  const lines = message.split("\n");
  const at = lines.findIndex((line) => line.trimStart().startsWith("↳") || line.startsWith("code: "));
  const insert = at < 0 ? lines.length : at;
  const context: string[] = [];
  if (workspace !== undefined) {
    context.push(render(`Workspace ${workspace.name} is ${stateText(workspace)}.`));
    if (workspace.claim !== undefined) context.push("It still holds its CPUs and memory.");
    if (workspace.directory !== undefined) context.push(`  Folder    ${render(workspace.directory)}`);
  }
  for (const action of visibleActions(receipt.next)) {
    const retry = action.kind === "resume" && receipt.method === "stop" && receipt.machine?.alias === "local";
    const command = render(
      retry
        ? `lando workspace:stop ${shellArg(workspace?.name ?? receipt.workspaceId)}`
        : workspaceActionCommand(action, workspace?.name),
    );
    const label = retry ? "Retry:" : actionLabel(action);
    if (!message.includes(command)) context.push(`${label.padEnd(12)} ${command}`);
  }
  lines.splice(insert, 0, ...context, ...warningLines(receipt).map(render));
  return lines.join("\n");
};

const seedAdvice = "To copy the project's data, start the project, then run this in the workspace folder:";

const seedCommands = (view: WorkspaceMutationView): readonly string[] => {
  if (view.receipt.method !== "create") return [];
  const databases = view.details?.databases ?? [];
  const folder = view.receipt.workspace?.directory;
  const projectRoot = view.projectRoot;
  if (folder === undefined || projectRoot === undefined) return [];
  const source = shellArg(relative(folder, projectRoot).split(sep).join("/"));
  return databases.flatMap(({ service, copies }) => {
    if (!copies) return [];
    const flag = databases.length > 1 ? ` --service ${shellArg(service)}` : "";
    return [`lando db:seed --from-path ${source}${flag}`];
  });
};

const receiptRows = (view: WorkspaceMutationView, hasSeedCommands: boolean): readonly Row[] => {
  const workspace = view.receipt.workspace;
  if (workspace === undefined) return [];
  const rows: Row[] = [];
  if (workspace.directory !== undefined) rows.push({ label: "Folder", value: workspace.directory });
  if (workspace.branch !== undefined)
    rows.push({
      label: "Branch",
      value: `${workspace.branch} (from ${workspace.commit.slice(0, 7)})`,
    });
  if (view.details?.appName !== undefined) rows.push({ label: "App", value: view.details.appName });
  if (workspace.services !== undefined && workspace.services.length > 0)
    rows.push({ label: "Services", value: workspace.services.join(", ") });
  if (workspace.routes !== undefined && workspace.routes.length > 0)
    rows.push({ label: "URL", value: workspace.routes.join(", ") });
  if (hasSeedCommands) rows.push({ label: "Database", value: "empty" });
  return rows;
};

const heading = ({ workspace, workspaceId, method }: WorkspaceReceipt): string => {
  const name = workspace?.name ?? workspaceId;
  if (method === "stop" && workspace?.state === "stopped" && workspace.directory !== undefined)
    return `Workspace ${name} is stopped. Its folder and data are kept.`;
  return workspace === undefined
    ? `Workspace ${name} is pending.`
    : `Workspace ${name} is ${stateText(workspace)}.`;
};

const releasedClaim = ({ method, delivery, completed, workspace }: WorkspaceReceipt): readonly string[] =>
  method === "stop" &&
  delivery === "settled" &&
  completed?.includes("stop") === true &&
  workspace?.state === "stopped" &&
  workspace.claim === undefined
    ? ["It no longer claims CPUs or memory."]
    : [];

export const buildWorkspaceMutationDocument = (view: WorkspaceMutationView, note?: string): UiDocument => {
  const commands = seedCommands(view);
  const rows = receiptRows(view, commands.length > 0);
  return uiDocument({
    title: heading(view.receipt),
    blocks: [
      ...(note === undefined ? [] : [uiText(note, { dim: true })]),
      ...(rows.length === 0 ? [] : [uiKv(rows)]),
      ...(commands.length === 0 ? [] : [uiText(seedAdvice), uiCode(commands.join("\n"))]),
      ...releasedClaim(view.receipt).map((line) => uiText(line)),
      ...warningLines(view.receipt).map((warning) => uiText(warning)),
    ],
  });
};

export const renderPlainWorkspaceMutationResult = (view: WorkspaceMutationView, note?: string): string => {
  const commands = seedCommands(view);
  return [
    ...(note === undefined ? [] : [note]),
    heading(view.receipt),
    ...receiptRows(view, commands.length > 0).map((row) => `  ${row.label.padEnd(9)} ${row.value}`),
    ...(commands.length === 0 ? [] : [seedAdvice, ...commands.map((command) => `  ${command}`)]),
    ...releasedClaim(view.receipt),
    ...warningLines(view.receipt),
  ].join("\n");
};
