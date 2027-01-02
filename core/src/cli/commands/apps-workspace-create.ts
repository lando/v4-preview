import { relative, sep } from "node:path";
import type { WorkspaceDetails } from "@lando/engine/workspaces/local";
import { shellArg } from "@lando/paths/shell-quote";
import type { ProjectedFailure } from "@lando/sdk/command-result";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import { type WorkspaceAction, type WorkspacePlacement, WorkspaceReceipt } from "@lando/sdk/schema";
import type { Redactor } from "@lando/sdk/secrets";
import {
  type UiBlock,
  type UiDocument,
  type UiTone,
  uiCode,
  uiDocument,
  uiKv,
  uiSection,
  uiText,
} from "@lando/sdk/ui";
import { Schema } from "effect";
import type { RendererMode } from "../renderer-selection";
import {
  budgetShareText,
  claimLimitRows,
  claimRows,
  stateText,
  visibleActions,
  workspaceActionCommand,
} from "./apps-workspace";
import { formatWorkspaceResources, headroomRows } from "./apps-workspace-budget";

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
  rows.push(...claimRows(workspace.claim));
  if (workspace.expiresAt !== undefined)
    rows.push({
      label: "Expires",
      value: workspace.expired ? `${workspace.expiresAt} (expired)` : workspace.expiresAt,
    });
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

const uninitializedAdvice = (
  view: WorkspaceMutationView,
): readonly { readonly note: string; readonly command: string }[] => {
  if (view.receipt.method !== "create") return [];
  const content = view.details?.uninitialized;
  if (content === undefined) return [];
  const items: { readonly note: string; readonly command: string }[] = [];
  if (content.submodules.length > 0)
    items.push({
      note: "This workspace has unpopulated Git submodules. To populate them, run this in the workspace folder:",
      command: "git submodule update --init --recursive",
    });
  if (content.lfsFiles.length > 0)
    items.push({
      note: "This workspace has unexpanded Git LFS pointer files. To download them, run this in the workspace folder:",
      command: "git lfs pull",
    });
  return items;
};

export const buildWorkspaceMutationDocument = (view: WorkspaceMutationView, note?: string): UiDocument => {
  const commands = seedCommands(view);
  const uninitialized = uninitializedAdvice(view);
  const rows = receiptRows(view, commands.length > 0);
  return uiDocument({
    title: heading(view.receipt),
    blocks: [
      ...(note === undefined ? [] : [uiText(note, { dim: true })]),
      ...(rows.length === 0 ? [] : [uiKv(rows)]),
      ...(commands.length === 0 ? [] : [uiText(seedAdvice), uiCode(commands.join("\n"))]),
      ...uninitialized.flatMap((item) => [uiText(item.note), uiCode(item.command)]),
      ...releasedClaim(view.receipt).map((line) => uiText(line)),
      ...warningLines(view.receipt).map((warning) => uiText(warning)),
    ],
  });
};

export const renderPlainWorkspaceMutationResult = (view: WorkspaceMutationView, note?: string): string => {
  const commands = seedCommands(view);
  const uninitialized = uninitializedAdvice(view);
  return [
    ...(note === undefined ? [] : [note]),
    heading(view.receipt),
    ...receiptRows(view, commands.length > 0).map((row) => `  ${row.label.padEnd(9)} ${row.value}`),
    ...(commands.length === 0 ? [] : [seedAdvice, ...commands.map((command) => `  ${command}`)]),
    ...uninitialized.flatMap((item) => [item.note, `  ${item.command}`]),
    ...releasedClaim(view.receipt),
    ...warningLines(view.receipt),
  ].join("\n");
};

type PlacementRow = { readonly label: string; readonly value: string; readonly tone?: UiTone };

const verdictTone = (verdict: WorkspacePlacement["candidates"][number]["verdict"]): UiTone => {
  switch (verdict) {
    case "fits":
      return "ok";
    case "fits-after-reconcile":
      return "info";
    case "refused":
    case "unreachable":
      return "warn";
  }
};

const placementReasonText = (candidate: WorkspacePlacement["candidates"][number]): string => {
  if (candidate.verdict === "unreachable") return `Machine did not answer (${candidate.reason}).`;
  if (candidate.verdict === "fits-after-reconcile")
    return "It fits once Lando releases what expired or stopped workspaces still reserve.";
  switch (candidate.reason) {
    case "first-fit":
    case "fits":
      return "It fits.";
    case "over-budget":
      return "It doesn't fit in the workspace budget.";
    case "host-pressure":
      return "There isn't enough free memory.";
    case "budget-unknown":
      return "Lando couldn't tell how much CPU and memory there is.";
    case "name-in-use":
      return "A workspace with this name already exists.";
    default:
      return candidate.verdict === "refused" ? `Refused (${candidate.reason}).` : candidate.reason;
  }
};

const placementHint = (candidate: WorkspacePlacement["candidates"][number]): string | undefined => {
  if (candidate.verdict !== "refused") return undefined;
  switch (candidate.reason) {
    case "over-budget":
      return "Stop an idle workspace with `lando workspace:stop <name>`, raise the budget with `lando workspace:budget`, pass smaller `--cpus`/`--memory`, or wait with `--wait`.";
    case "host-pressure":
      return "Free host memory, stop an idle workspace with `lando workspace:stop <name>`, pass smaller `--memory`, or wait with `--wait`.";
    case "budget-unknown":
      return "Set an explicit budget with `lando workspace:budget --cpus <n> --memory <size>`.";
    default:
      return undefined;
  }
};

const candidateRows = (candidate: WorkspacePlacement["candidates"][number]): readonly PlacementRow[] => {
  const rows: PlacementRow[] = [
    { label: "Result", value: placementReasonText(candidate), tone: verdictTone(candidate.verdict) },
  ];
  if ("requested" in candidate && candidate.requested !== undefined)
    rows.push(...claimLimitRows(candidate.requested), {
      label: "Needs",
      value: budgetShareText(candidate.requested),
    });
  if ("budget" in candidate && candidate.budget !== undefined)
    rows.push({ label: "Budget", value: formatWorkspaceResources(candidate.budget) });
  if ("claimed" in candidate && candidate.claimed !== undefined)
    rows.push({ label: "Reserved", value: formatWorkspaceResources(candidate.claimed) });
  if (
    "reclaimable" in candidate &&
    candidate.reclaimable !== undefined &&
    (candidate.reclaimable.cpus > 0 || candidate.reclaimable.memoryBytes > 0)
  )
    rows.push({ label: "Reclaimable", value: formatWorkspaceResources(candidate.reclaimable) });
  if ("headroom" in candidate && candidate.headroom !== undefined)
    rows.push(...headroomRows(candidate.headroom));
  return rows;
};

const dryRunNote = "Dry run: nothing was created.";

const candidateTitle = ({ machine }: WorkspacePlacement["candidates"][number]): string =>
  machine === "local" ? "This computer" : `Machine ${machine}`;

/** Which machine gets the workspace matters only when there was a choice. */
const chosenRows = ({ mode, chosen }: WorkspacePlacement): readonly PlacementRow[] =>
  mode === "local"
    ? []
    : [{ label: "Chosen", value: chosen ?? "none", tone: chosen === undefined ? "warn" : "ok" }];

export const buildWorkspacePlacementDocument = (placement: WorkspacePlacement): UiDocument => {
  const chosen = chosenRows(placement);
  const blocks: UiBlock[] = [
    uiText(dryRunNote, { dim: true }),
    ...(chosen.length === 0 ? [] : [uiKv([...chosen])]),
  ];
  const sections = placement.candidates.map((candidate) => {
    const hint = placementHint(candidate);
    return uiSection(candidateTitle(candidate), [
      uiKv(
        candidateRows(candidate).map((row) => ({
          label: row.label,
          value: row.value,
          ...(row.tone === undefined ? {} : { tone: row.tone }),
        })),
      ),
      ...(hint === undefined ? [] : [uiText(hint)]),
    ]);
  });
  return uiDocument({
    title: "Workspace dry run",
    blocks,
    ...(sections.length === 0 ? {} : { sections }),
  });
};

export const renderPlainWorkspacePlacementResult = (placement: WorkspacePlacement): string => {
  const lines = [dryRunNote, ...chosenRows(placement).map((row) => `  ${row.label.padEnd(12)} ${row.value}`)];
  for (const candidate of placement.candidates) {
    lines.push(`${candidateTitle(candidate)}:`);
    for (const row of candidateRows(candidate)) lines.push(`  ${row.label.padEnd(12)} ${row.value}`);
    const hint = placementHint(candidate);
    if (hint !== undefined) lines.push(`  ${hint}`);
  }
  return lines.join("\n");
};
