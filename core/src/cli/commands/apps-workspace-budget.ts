import type { WorkspaceBudgetResult } from "@lando/engine/workspaces/local";
import type { WorkspaceHeadroom } from "@lando/sdk/schema";
import {
  type UiBlock,
  type UiDocument,
  type UiTone,
  uiDocument,
  uiKv,
  uiSection,
  uiText,
} from "@lando/sdk/ui";

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

export const formatWorkspaceBytes = (bytes: number): string => {
  if (bytes === 0) return "0 MiB";
  if (bytes >= GiB && bytes % GiB === 0) return `${bytes / GiB} GiB`;
  if (bytes >= GiB && (bytes * 10) % GiB === 0) return `${(bytes / GiB).toFixed(1)} GiB`;
  if (bytes >= MiB && bytes % MiB === 0) return `${bytes / MiB} MiB`;
  if (bytes >= GiB) return `${(bytes / GiB).toFixed(2)} GiB`;
  return `${Math.round(bytes / MiB)} MiB`;
};

export const formatWorkspaceCpus = (cpus: number): string => `${cpus} ${cpus === 1 ? "CPU" : "CPUs"}`;

export const formatWorkspaceResources = ({
  cpus,
  memoryBytes,
}: {
  readonly cpus: number;
  readonly memoryBytes: number;
}): string => `${formatWorkspaceCpus(cpus)}, ${formatWorkspaceBytes(memoryBytes)}`;

type Row = { readonly label: string; readonly value: string; readonly tone?: UiTone };

export const headroomRows = (headroom: WorkspaceHeadroom): readonly Row[] => {
  const rows: Row[] = [];
  if (headroom.detectedCpus !== undefined)
    rows.push({ label: "Host CPUs", value: String(headroom.detectedCpus) });
  if (headroom.detectedMemoryBytes !== undefined)
    rows.push({ label: "Host RAM", value: formatWorkspaceBytes(headroom.detectedMemoryBytes) });
  if (headroom.availableMemoryBytes !== undefined)
    rows.push({ label: "Available", value: formatWorkspaceBytes(headroom.availableMemoryBytes) });
  if (
    headroom.effectiveAvailableMemoryBytes !== undefined &&
    headroom.effectiveAvailableMemoryBytes !== headroom.availableMemoryBytes
  )
    rows.push({
      label: "Effective",
      value: formatWorkspaceBytes(headroom.effectiveAvailableMemoryBytes),
    });
  if (headroom.loadAverage1m !== undefined)
    rows.push({ label: "Load (1m)", value: headroom.loadAverage1m.toFixed(2) });
  return rows;
};

const budgetRows = (result: WorkspaceBudgetResult): readonly Row[] => [
  {
    label: "Budget",
    value:
      result.budget === undefined
        ? "unknown"
        : `${formatWorkspaceResources(result.budget)} (${result.source})`,
    ...(result.budget === undefined ? { tone: "warn" as const } : {}),
  },
  {
    label: "Reserved",
    value: formatWorkspaceResources(result.claimed),
    ...(result.overcommitted ? { tone: "warn" as const } : {}),
  },
  ...(result.expiredClaimed === undefined
    ? []
    : [
        {
          label: "Expired",
          value: `${formatWorkspaceResources(result.expiredClaimed)} (reclaimable on next create/start)`,
          tone: "info" as const,
        },
      ]),
  ...(result.overcommitted ? [{ label: "Status", value: "overcommitted", tone: "warn" as const }] : []),
];

const budgetNotes = (result: WorkspaceBudgetResult): readonly string[] => {
  const notes: string[] = [];
  if (result.budget === undefined)
    notes.push(
      "Host resources could not be detected. Run `lando workspace:budget --cpus <n> --memory <size>` to set an explicit budget.",
    );
  if (result.overcommitted)
    notes.push(
      result.expiredClaimed !== undefined
        ? "Current claims exceed the budget, though expired workspace claims will be reclaimed on the next create or start."
        : "Current claims exceed the budget. New workspace starts are blocked until capacity is freed or the budget is raised.",
    );
  return notes;
};

export const buildWorkspaceBudgetDocument = (result: WorkspaceBudgetResult): UiDocument => {
  const blocks: UiBlock[] = [
    uiKv(
      budgetRows(result).map((row) => ({
        label: row.label,
        value: row.value,
        ...(row.tone === undefined ? {} : { tone: row.tone }),
      })),
    ),
    ...budgetNotes(result).map((line) => uiText(line)),
  ];
  const host = headroomRows(result.headroom);
  return uiDocument({
    title: "Workspace budget",
    blocks,
    ...(host.length === 0 ? {} : { sections: [uiSection("Host headroom", [uiKv([...host])])] }),
  });
};

export const renderPlainWorkspaceBudgetResult = (result: WorkspaceBudgetResult): string => {
  const host = headroomRows(result.headroom);
  return [
    "Workspace budget",
    ...budgetRows(result).map((row) => `  ${row.label.padEnd(10)} ${row.value}`),
    ...budgetNotes(result),
    ...(host.length === 0
      ? []
      : ["Host headroom:", ...host.map((row) => `  ${row.label.padEnd(10)} ${row.value}`)]),
  ].join("\n");
};
