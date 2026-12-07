import type { LandoEvent } from "@lando/sdk/services";
import { DateTime, Effect } from "effect";

import { repeatPaint } from "./paint-timer.ts";
import { styleFrame } from "./task-tree-style.ts";

export const TOOLING_TREE_PREFIX = "tooling:";

const STATUS_INTERVAL_MS = 100;

export const isToolingTreeParentId = (parentId: string): boolean => parentId.startsWith(TOOLING_TREE_PREFIX);

export const toolingNameFromParentId = (parentId: string): string =>
  parentId.slice(TOOLING_TREE_PREFIX.length);

const formatQuietDuration = (durationMs: number): string => {
  if (durationMs < 1000) return `  ${Math.round(durationMs)}ms`;
  return `  ${(durationMs / 1000).toFixed(1)}s`;
};

export const formatToolingStatusLines = (
  tool: string,
  elapsedMs: number,
  color: boolean,
): ReadonlyArray<string> => styleFrame([`╰─ executing ${tool}${formatQuietDuration(elapsedMs)}`], color);

const parentIdOf = (event: LandoEvent): string | undefined => {
  const value = Reflect.get(event, "parentId");
  return typeof value === "string" ? value : undefined;
};

const taskIdOf = (event: LandoEvent): string | undefined => {
  const value = Reflect.get(event, "taskId");
  return typeof value === "string" ? value : undefined;
};

export type ToolingStatusHandle = {
  readonly setFooter: (lines: ReadonlyArray<string>) => void;
  readonly clearFooter: () => void;
};

export type ToolingStatusPainter = {
  readonly consume: (
    event: LandoEvent,
    acquire: Effect.Effect<{ readonly controller: ToolingStatusHandle } | undefined>,
  ) => Effect.Effect<boolean>;
  readonly stop: () => void;
};

export const createToolingStatusPainter = (
  color: boolean,
  now: () => number = () => DateTime.toEpochMillis(DateTime.nowUnsafe()),
  isClosing: () => boolean = () => false,
): ToolingStatusPainter => {
  let timer: ReturnType<typeof repeatPaint> | undefined;
  let startedAt = 0;
  let tool = "";
  let handle: ToolingStatusHandle | undefined;

  const paint = (): void => {
    if (handle === undefined || isClosing()) return;
    handle.setFooter(formatToolingStatusLines(tool, now() - startedAt, color));
  };

  const stop = (): void => {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
    handle?.clearFooter();
    handle = undefined;
    tool = "";
  };

  const consume = Effect.fnUntraced(function* (
    event: LandoEvent,
    acquire: Effect.Effect<{ readonly controller: ToolingStatusHandle } | undefined>,
  ): Effect.fn.Return<boolean> {
    const parentId = parentIdOf(event);
    if (event._tag === "task.tree.start" && parentId !== undefined && isToolingTreeParentId(parentId)) {
      if (isClosing()) return true;
      const substrate = yield* acquire;
      if (substrate === undefined || isClosing()) return true;
      stop();
      tool = toolingNameFromParentId(parentId);
      handle = substrate.controller;
      startedAt = now();
      paint();
      timer = repeatPaint(paint, STATUS_INTERVAL_MS);
      return true;
    }
    if (event._tag === "task.tree.complete" && parentId !== undefined && isToolingTreeParentId(parentId)) {
      stop();
      return true;
    }
    if (parentId !== undefined && isToolingTreeParentId(parentId)) return true;
    const taskId = taskIdOf(event);
    if (taskId !== undefined && isToolingTreeParentId(taskId)) return true;
    return false;
  });

  return { consume, stop };
};
