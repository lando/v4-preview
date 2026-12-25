import type { TaskCompleteEvent } from "@lando/sdk/events";
import type { AbsolutePath } from "@lando/sdk/schema";
import type { TaskDetailRing } from "./task-detail-ring.ts";
import { wrapFrameLines } from "./task-tree-frame.ts";
import { INFO_MARKER, PENDING_MARKER, SPINNER_FRAMES, WARNED_MARKER, styleFrame } from "./task-tree-style.ts";

export type TaskStatus = "pending" | "running" | "done" | "failed";

export interface TaskState {
  readonly id: string;
  readonly transcriptPath: AbsolutePath | undefined;
  label: string;
  status: TaskStatus;
  /** Set on a `done` task that completed with warnings. */
  warned?: boolean;
  info?: boolean;
  disposition?: TaskCompleteEvent["disposition"];
  summary: string | undefined;
  durationMs: number | undefined;
  exitCode: number | undefined;
  remediation: string | undefined;
  readonly ring: TaskDetailRing;
}

export interface TreeState {
  readonly parentId: string;
  readonly childCount: number;
  label: string;
  done: boolean;
  summary: string | undefined;
  succeeded: number;
  failed: number;
  durationMs: number | undefined;
  /** Set when the tree's work failed or was interrupted; absent means it succeeded. */
  outcome?: "failure" | "interrupted" | undefined;
}

export interface TaskTreeRenderState {
  readonly tree: TreeState | undefined;
  readonly tasks: ReadonlyMap<string, TaskState>;
  readonly order: ReadonlyArray<string>;
  readonly spinningTaskIds: ReadonlySet<string>;
  readonly spinnerFrame: number;
  readonly expandedTaskId: string | undefined;
  readonly expandedLines: ReadonlyArray<string>;
  readonly terminalColumns: number | undefined;
}

export { SPINNER_FRAMES, styleFrame };

const assertNever = (value: never): never => {
  throw new Error(`Unexpected task-tree variant: ${String(value)}`);
};

const formatQuietDuration = (durationMs: number | undefined): string => {
  if (durationMs === undefined) return "";
  if (durationMs < 1000) return `  ${Math.round(durationMs)}ms`;
  return `  ${(durationMs / 1000).toFixed(1)}s`;
};

const runningCount = (state: TaskTreeRenderState): number =>
  state.order.filter((id) => state.tasks.get(id)?.status === "running").length;

const runningMarker = (state: TaskTreeRenderState, task: TaskState): string =>
  state.spinningTaskIds.has(task.id)
    ? (SPINNER_FRAMES[state.spinnerFrame % SPINNER_FRAMES.length] ?? "·")
    : "·";

const parentLine = (state: TaskTreeRenderState): string | undefined => {
  const tree = state.tree;
  if (tree === undefined) return undefined;
  return `╭─ ${tree.done ? (tree.summary ?? tree.label) : tree.label}`;
};

const doneLine = (task: TaskState): string => {
  const label = task.summary ?? task.label;
  const duration = formatQuietDuration(task.durationMs);
  if (task.warned === true) return `│ ${WARNED_MARKER} ${label}${duration}`;
  if (task.info === true) return `│ ${INFO_MARKER} ${label}${duration}`;
  const marker = task.disposition === "skipped" ? "–" : "✓";
  return `│ ${marker} ${label}${duration}`;
};

const childGlyphLine = (state: TaskTreeRenderState, task: TaskState): string => {
  switch (task.status) {
    case "pending":
      return `│ ${PENDING_MARKER} ${task.label}`;
    case "running":
      return `│ ${runningMarker(state, task)} ${task.label}`;
    case "done":
      return doneLine(task);
    case "failed": {
      const label = task.summary ?? task.label;
      const exitSuffix = task.exitCode === undefined ? "" : ` (exit ${task.exitCode})`;
      return `│ ✗ ${label}${exitSuffix}${formatQuietDuration(task.durationMs)}`;
    }
    default:
      return assertNever(task.status);
  }
};

const footerLine = (state: TaskTreeRenderState): string | undefined => {
  const tree = state.tree;
  if (tree === undefined) return undefined;
  if (!tree.done) return `╰─ ${runningCount(state)}/${tree.childCount} running`;
  const duration = formatQuietDuration(tree.durationMs);
  if (tree.failed === 0) {
    switch (tree.outcome) {
      case undefined:
        return `╰─ done${duration}`;
      case "failure":
        return `╰─ failed${duration}`;
      case "interrupted":
        return `╰─ interrupted${duration}`;
      default:
        return assertNever(tree.outcome);
    }
  }
  if (tree.succeeded === 0) return `╰─ ${tree.failed} failed${duration}`;
  return `╰─ ${tree.succeeded} ok · ${tree.failed} failed${duration}`;
};

// Cache hits and ordinary completions share ✓. Keep their colors distinct across wrapping.
const renderRows = (
  state: TaskTreeRenderState,
  rows: readonly (string | TaskState)[],
  color?: boolean,
): ReadonlyArray<string> => {
  const lines: string[] = [];
  const cachedRows = new Set<number>();
  for (const row of rows) {
    if (typeof row !== "string" && row.status === "done" && row.disposition === "cached")
      cachedRows.add(lines.length);
    const line = typeof row === "string" ? row : childGlyphLine(state, row);
    lines.push(...wrapFrameLines([line], state.terminalColumns));
  }
  return color === undefined ? lines : styleFrame(lines, color, cachedRows);
};

export const renderTreeFrame = (state: TaskTreeRenderState, color?: boolean): ReadonlyArray<string> => {
  const lines: (string | TaskState)[] = [];
  const parent = parentLine(state);
  if (parent !== undefined) lines.push(parent);
  for (const id of state.order) {
    const task = state.tasks.get(id);
    if (task === undefined) continue;
    if (task.status === "pending" && state.tree?.done === true) continue;
    lines.push(task);
    if (task.status === "running") {
      for (const detail of task.ring.lines()) lines.push(`│    ${detail}`);
    }
    if (task.status === "failed" && task.remediation !== undefined) lines.push(`│    ↳ ${task.remediation}`);
  }
  const footer = footerLine(state);
  if (footer !== undefined) lines.push(footer);
  return renderRows(state, lines, color);
};

const renderExpandedFrame = (
  state: TaskTreeRenderState,
  task: TaskState,
  color?: boolean,
): ReadonlyArray<string> => {
  const lines = [`╭─ ${task.label}`, task, ...state.expandedLines.map((line) => `│    ${line}`), "╰─ tail"];
  return renderRows(state, lines, color);
};

export const renderLogicalFrame = (state: TaskTreeRenderState, color?: boolean): ReadonlyArray<string> => {
  const expanded = state.expandedTaskId === undefined ? undefined : state.tasks.get(state.expandedTaskId);
  return expanded === undefined ? renderTreeFrame(state, color) : renderExpandedFrame(state, expanded, color);
};
