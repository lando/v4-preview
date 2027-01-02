import { type WorkspaceListResult, effectiveLimits } from "@lando/engine/workspaces/local";
import { shellArg } from "@lando/paths/shell-quote";
import type { WorkspaceAction, WorkspaceClaim, WorkspaceInfo, WorkspaceStatus } from "@lando/sdk/schema";
import {
  type UiBlock,
  type UiDocument,
  type UiTone,
  uiDocument,
  uiKv,
  uiList,
  uiSection,
  uiTable,
  uiText,
} from "@lando/sdk/ui";
import { DateTime } from "effect";
import { formatWorkspaceBytes, formatWorkspaceCpus } from "./apps-workspace-budget";

const LIST_COLUMNS = ["NAME", "STATE", "BRANCH", "FROM", "CHECKED"] as const;

export const stateText = (row: Pick<WorkspaceInfo, "state" | "reason">): string =>
  row.reason === undefined ? row.state : `${row.state} (${row.reason})`;

const stateTone = (state: WorkspaceInfo["state"]): UiTone => {
  switch (state) {
    case "running":
      return "ok";
    case "stopped":
      return "skipped";
    case "partial":
    case "stopping":
    case "removing":
      return "warn";
    case "pending":
    case "creating":
    case "starting":
      return "info";
  }
};

const shortCommit = (commit: string): string => commit.slice(0, 7);

const ageText = (observedAt: string | undefined): string => {
  if (observedAt === undefined) return "recorded";
  const elapsed = Math.max(
    0,
    DateTime.toEpochMillis(DateTime.nowUnsafe()) - DateTime.toEpochMillis(DateTime.makeUnsafe(observedAt)),
  );
  const seconds = Math.round(elapsed / 1000);
  if (seconds < 60) return `recorded ${seconds} s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `recorded ${minutes} m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `recorded ${hours} h ago`;
  return `recorded ${Math.round(hours / 24)} d ago`;
};

const checkedText = (row: Pick<WorkspaceInfo, "state" | "fresh" | "observedAt" | "directory">): string =>
  row.state === "pending" || row.directory === undefined ? "-" : row.fresh ? "now" : ageText(row.observedAt);

const listCells = (row: WorkspaceListResult["workspaces"][number]): readonly string[] => [
  row.name,
  stateText(row),
  row.branch ?? "-",
  shortCommit(row.commit),
  checkedText(row),
];

const plainTable = (columns: readonly string[], rows: ReadonlyArray<readonly string[]>): string => {
  if (rows.length === 0) return "No workspaces.";
  const widths = columns.map((header, index) =>
    Math.max(header.length, ...rows.map((row) => (row[index] ?? "").length)),
  );
  const line = (cells: readonly string[]) =>
    cells
      .map((cell, index) => (index === cells.length - 1 ? cell : cell.padEnd(widths[index] ?? 0)))
      .join("  ");
  return [line(columns), ...rows.map(line)].join("\n");
};

export const buildWorkspaceListDocument = (result: WorkspaceListResult, note?: string): UiDocument =>
  uiDocument({
    title: "Workspaces",
    blocks: [
      ...(note === undefined ? [] : [uiText(note, { dim: true })]),
      uiTable(
        LIST_COLUMNS,
        result.workspaces.map((row) =>
          listCells(row).map((text, index) => (index === 1 ? { text, tone: stateTone(row.state) } : text)),
        ),
        { empty: "No workspaces." },
      ),
    ],
  });

export const renderPlainWorkspaceListResult = (result: WorkspaceListResult, note?: string): string =>
  [note, plainTable(LIST_COLUMNS, result.workspaces.map(listCells))]
    .filter((line): line is string => line !== undefined)
    .join("\n");

const limitsText = (claim: WorkspaceClaim): string | undefined => {
  const { cpus, memoryBytes } = effectiveLimits(claim) ?? {};
  if (cpus === undefined && memoryBytes === undefined) return undefined;
  if (claim.enforcement === "advisory")
    return claim.provider === undefined
      ? "Not applied. The provider can't limit this app's containers."
      : `Not applied. The ${claim.provider} provider can't limit this app's containers.`;
  const limits = [
    ...(cpus === undefined ? [] : [formatWorkspaceCpus(cpus)]),
    ...(memoryBytes === undefined
      ? []
      : [`${formatWorkspaceBytes(memoryBytes)}${cpus === undefined ? " of memory" : ""}`]),
  ];
  const text = `${limits.join(" and ")} for each container`;
  return claim.enforcement === "pending" ? `${text}, once the app starts` : text;
};

type StatusRow = { readonly label: string; readonly value: string; readonly tone?: UiTone };

export const claimLimitRows = (claim: WorkspaceClaim): readonly StatusRow[] => {
  const value = limitsText(claim);
  return value === undefined ? [] : [{ label: "Limits", value }];
};

export const budgetShareText = ({ cpus, memoryBytes }: WorkspaceClaim): string =>
  `${formatWorkspaceCpus(cpus)} and ${formatWorkspaceBytes(memoryBytes)} of the workspace budget`;

/** What a workspace's containers are limited to, and what it takes from the budget, which limits nothing. */
export const claimRows = (claim: WorkspaceClaim | undefined): readonly StatusRow[] =>
  claim === undefined ? [] : [...claimLimitRows(claim), { label: "Reserved", value: budgetShareText(claim) }];

const approvalText = (trust: NonNullable<WorkspaceInfo["trust"]>): string => {
  switch (trust) {
    case "none-required":
      return "nothing needed it";
    case "inherited":
      return "for the project";
    case "workspace-approved":
      return "for this workspace";
    case "approval-required":
      return "not yet";
  }
};

const statusRows = (status: WorkspaceStatus): readonly StatusRow[] => {
  const workspace = status.workspace;
  if (workspace === undefined)
    return [
      { label: "ID", value: status.workspaceId },
      { label: "State", value: "not recorded" },
    ];
  const checked = checkedText(workspace);
  return [
    { label: "Name", value: workspace.name },
    { label: "ID", value: workspace.workspaceId },
    { label: "State", value: stateText(workspace), tone: stateTone(workspace.state) },
    ...(workspace.directory === undefined ? [] : [{ label: "Folder", value: workspace.directory }]),
    ...(workspace.branch === undefined ? [] : [{ label: "Branch", value: workspace.branch }]),
    { label: "From", value: shortCommit(workspace.commit) },
    ...(workspace.headCommit === undefined
      ? []
      : [{ label: "Commit", value: shortCommit(workspace.headCommit) }]),
    ...(checked === "-" ? [] : [{ label: "Checked", value: checked }]),
    ...(workspace.routes === undefined || workspace.routes.length === 0
      ? []
      : [{ label: "URL", value: workspace.routes.join(", ") }]),
    ...(workspace.trust === undefined ? [] : [{ label: "Approved", value: approvalText(workspace.trust) }]),
    ...(workspace.services === undefined || workspace.services.length === 0
      ? []
      : [{ label: "Services", value: workspace.services.join(", ") }]),
    ...claimRows(workspace.claim),
    ...(workspace.expiresAt === undefined
      ? []
      : [
          {
            label: "Expires",
            value: workspace.expired ? `${workspace.expiresAt} (expired)` : workspace.expiresAt,
            ...(workspace.expired ? { tone: "warn" as const } : {}),
          },
        ]),
  ];
};

const pendingText = (pending: NonNullable<WorkspaceStatus["pending"]>): string => {
  const outcome = pending.outcome === undefined ? "" : `, ${pending.outcome}`;
  return `${pending.method} ${pending.requestId} (${pending.delivery}${outcome})`;
};

export const visibleActions = (actions: readonly WorkspaceAction[]): readonly WorkspaceAction[] => {
  const offersStart = actions.some(
    (action) => action.kind === "supersede" && action.id === "apps:workspace:start",
  );
  return actions.filter((action) => !(offersStart && action.kind === "resume"));
};

export const workspaceActionCommand = (action: WorkspaceAction, workspaceName?: string): string => {
  const command = action.id.startsWith("apps:") ? action.id.slice("apps:".length) : action.id;
  switch (action.kind) {
    case "inspect":
    case "supersede":
      return `lando ${command} ${shellArg(workspaceName ?? action.args.workspace)}`;
    case "resume":
      return `lando ${command} --request ${shellArg(action.flags.request)}`;
  }
};

const approvalLine = (status: WorkspaceStatus): string | undefined => {
  const workspace = status.workspace;
  if (workspace === undefined || workspace.state !== "stopped" || workspace.reason !== "approval-required")
    return undefined;
  return `Run in a terminal:  lando workspace:start ${shellArg(workspace.name)}`;
};

const statusCommands = (status: WorkspaceStatus): readonly string[] =>
  visibleActions(status.next)
    .filter(({ kind }) => kind !== "inspect")
    .map((action) => workspaceActionCommand(action, status.workspace?.name));

const commandsTitle = (commands: readonly string[]): string =>
  commands.length === 1 ? "Next" : "Choose one";

export const buildWorkspaceStatusDocument = (result: WorkspaceStatus, note?: string): UiDocument => {
  const rows = statusRows(result);
  const approval = approvalLine(result);
  const commands = statusCommands(result);
  const blocks: UiBlock[] = [];
  if (note !== undefined) blocks.push(uiText(note, { dim: true }));
  blocks.push(
    uiKv(
      rows.map((row) => ({
        label: row.label,
        value: row.value,
        ...(row.tone === undefined ? {} : { tone: row.tone }),
      })),
    ),
  );
  if (result.pending !== undefined)
    blocks.push(uiKv([{ label: "Request", value: pendingText(result.pending) }]));
  if (approval !== undefined) blocks.push(uiText(approval));
  return uiDocument({
    title: "Workspace",
    blocks,
    ...(commands.length === 0
      ? {}
      : { sections: [uiSection(commandsTitle(commands), [uiList([...commands], { style: "bullet" })])] }),
  });
};

export const renderPlainWorkspaceStatusResult = (result: WorkspaceStatus, note?: string): string => {
  const workspace = result.workspace;
  const lines = [
    ...(note === undefined ? [] : [note]),
    workspace === undefined ? `Workspace ${result.workspaceId}` : `Workspace ${workspace.name}`,
    ...statusRows(result).map((row) => `  ${row.label.padEnd(9)} ${row.value}`),
    ...(result.pending === undefined ? [] : [`  ${"Request".padEnd(9)} ${pendingText(result.pending)}`]),
  ];
  const approval = approvalLine(result);
  if (approval !== undefined) lines.push(approval);
  const commands = statusCommands(result);
  if (commands.length > 0)
    lines.push(`${commandsTitle(commands)}:`, ...commands.map((command) => `  ${command}`));
  return lines.join("\n");
};
