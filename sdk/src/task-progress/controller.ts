import { Cause, Effect, Exit } from "effect";

import type { TaskCompleteEvent, TaskTreeChild } from "../events/task.ts";
import type { AbsolutePath } from "../schema/primitives.ts";
import {
  type ProgressEmitter,
  type TaskOutcome,
  publishTaskComplete,
  publishTaskDetail,
  publishTaskFail,
  publishTaskStart,
  publishTreeComplete,
  publishTreeStart,
} from "./publish.ts";

export const startChildTaskId = (parentId: string, localId: string): string => `${parentId}:${localId}`;

export interface TaskTreeSummaries<A> {
  readonly success: (result: A) => string;
  readonly failure: string;
  readonly interrupt: string;
}

export interface TaskStartOptions {
  readonly transcriptPath?: AbsolutePath;
}

export interface TaskFailOptions {
  readonly durationMs?: number;
  readonly exitCode?: number;
  readonly remediation?: string;
}

export interface TaskTreeController {
  readonly parentId: string;
  readonly childId: (localId: string) => string;
  readonly start: Effect.Effect<void>;
  readonly startTask: (localId: string, options?: TaskStartOptions) => Effect.Effect<void>;
  readonly completeTask: (
    localId: string,
    summary?: string,
    durationMs?: number,
    disposition?: TaskCompleteEvent["disposition"],
  ) => Effect.Effect<void>;
  /** Settle a child as complete-with-warnings: counted as succeeded, painted as a warning. */
  readonly warnTask: (localId: string, summary?: string, durationMs?: number) => Effect.Effect<void>;
  /**
   * Settle a child with a neutral, reader-owned result (an app answered with an
   * error, for example): counted as succeeded, painted as neither success nor warning.
   */
  readonly infoTask: TaskTreeController["completeTask"];
  readonly failTask: (localId: string, summary?: string, options?: TaskFailOptions) => Effect.Effect<void>;
  readonly detail: (localId: string, stream: "stdout" | "stderr", line: string) => Effect.Effect<void>;
  readonly settleSuccess: (summary: string, durationMs?: number) => Effect.Effect<void>;
  readonly settleFailure: (summary: string, durationMs?: number) => Effect.Effect<void>;
  readonly settleInterrupt: (summary: string, durationMs?: number) => Effect.Effect<void>;
  readonly close: (summary?: string, durationMs?: number) => Effect.Effect<void>;
}

export interface MakeTaskTreeArgs {
  readonly parentId: string;
  readonly label: string;
  readonly children: ReadonlyArray<TaskTreeChild>;
  readonly mode?: "list" | "grid";
  readonly prefixChildIds?: boolean;
  readonly now?: () => number;
}

const elapsedMs = (startedAt: number, now: number): number => Math.round(now - startedAt);

export const makeTaskTree = (
  events: ProgressEmitter | undefined,
  args: MakeTaskTreeArgs,
): TaskTreeController => {
  const nowFn = args.now ?? (() => performance.now());
  const prefix = args.prefixChildIds === true;
  const childId = (localId: string): string => (prefix ? startChildTaskId(args.parentId, localId) : localId);
  const labels = new Map(args.children.map((child) => [child.id, child.label]));
  const started = new Set<string>();
  const succeeded = new Set<string>();
  const failed = new Set<string>();
  const childStartedAt = new Map<string, number>();
  let treeStartedAt = nowFn();
  let opened = false;
  let closed = false;

  const settleChild = (
    localId: string,
    outcome: "complete" | "fail",
    summary?: string,
    options?: TaskFailOptions & {
      readonly outcome?: TaskOutcome;
      readonly disposition?: TaskCompleteEvent["disposition"];
    },
  ): Effect.Effect<void> => {
    if (succeeded.has(localId) || failed.has(localId)) return Effect.void;
    const taskId = childId(localId);
    const origin = childStartedAt.get(localId) ?? treeStartedAt;
    const durationMs = options?.durationMs ?? elapsedMs(origin, nowFn());
    switch (outcome) {
      case "complete":
        succeeded.add(localId);
        return publishTaskComplete(events, {
          taskId,
          ...(summary === undefined ? {} : { summary }),
          ...(options?.disposition === undefined ? {} : { disposition: options.disposition }),
          ...(options?.outcome === undefined ? {} : { outcome: options.outcome }),
          durationMs,
        });
      case "fail":
        failed.add(localId);
        return publishTaskFail(events, {
          taskId,
          ...(summary === undefined ? {} : { summary }),
          ...(options?.exitCode === undefined ? {} : { exitCode: options.exitCode }),
          ...(options?.remediation === undefined ? {} : { remediation: options.remediation }),
          durationMs,
        });
      default: {
        const exhaustive: never = outcome;
        return exhaustive;
      }
    }
  };

  const startDeclared = (localId: string, options?: TaskStartOptions): Effect.Effect<void> => {
    if (started.has(localId)) return Effect.void;
    started.add(localId);
    childStartedAt.set(localId, nowFn());
    return publishTaskStart(events, {
      taskId: childId(localId),
      parentId: args.parentId,
      label: labels.get(localId) ?? localId,
      ...(options?.transcriptPath === undefined ? {} : { transcriptPath: options.transcriptPath }),
    });
  };

  const closeTree = (
    summary?: string,
    durationMs?: number,
    outcome?: "failure" | "interrupted",
  ): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (!opened || closed) return Effect.void;
      closed = true;
      // A failed child makes the tree a failure even when the producer closes it directly.
      const resolved = outcome ?? (failed.size > 0 ? "failure" : undefined);
      return publishTreeComplete(events, {
        parentId: args.parentId,
        ...(summary === undefined ? {} : { summary }),
        succeeded: succeeded.size,
        failed: failed.size,
        durationMs: durationMs ?? elapsedMs(treeStartedAt, nowFn()),
        ...(resolved === undefined ? {} : { outcome: resolved }),
      });
    });

  const unsettled = (child: TaskTreeChild): boolean => !succeeded.has(child.id) && !failed.has(child.id);

  // Success settles every declared child: the work ran to completion.
  const completeRemaining: Effect.Effect<void> = Effect.suspend(() =>
    Effect.forEach(
      args.children.filter(unsettled),
      (child) => startDeclared(child.id).pipe(Effect.andThen(settleChild(child.id, "complete"))),
      { discard: true },
    ),
  );

  // Failure fails only children that were running; never-started children stay pending.
  const failRunning = (summary: string): Effect.Effect<void> =>
    Effect.suspend(() =>
      Effect.forEach(
        args.children.filter((child) => started.has(child.id) && unsettled(child)),
        (child) => settleChild(child.id, "fail", summary),
        { discard: true },
      ),
    );

  return {
    parentId: args.parentId,
    childId,
    start: Effect.sync(() => {
      opened = true;
      treeStartedAt = nowFn();
    }).pipe(
      Effect.andThen(
        publishTreeStart(events, {
          parentId: args.parentId,
          label: args.label,
          children: args.children.map((child) => ({ id: childId(child.id), label: child.label })),
          ...(args.mode === undefined ? {} : { mode: args.mode }),
        }),
      ),
    ),
    startTask: startDeclared,
    completeTask: (localId, summary, durationMs, disposition) =>
      settleChild(localId, "complete", summary, {
        ...(durationMs === undefined ? {} : { durationMs }),
        disposition,
      }),
    warnTask: (localId, summary, durationMs) =>
      settleChild(localId, "complete", summary, {
        outcome: "warn",
        ...(durationMs === undefined ? {} : { durationMs }),
      }),
    infoTask: (localId, summary, durationMs, disposition) =>
      settleChild(localId, "complete", summary, {
        outcome: "info",
        disposition,
        ...(durationMs === undefined ? {} : { durationMs }),
      }),
    failTask: (localId, summary, options) => settleChild(localId, "fail", summary, options),
    detail: (localId, stream, line) =>
      Effect.suspend(() =>
        closed || succeeded.has(localId) || failed.has(localId)
          ? Effect.void
          : publishTaskDetail(events, { taskId: childId(localId), stream, line }),
      ),
    settleSuccess: (summary, durationMs) =>
      completeRemaining.pipe(Effect.andThen(closeTree(summary, durationMs))),
    settleFailure: (summary, durationMs) =>
      failRunning(summary).pipe(Effect.andThen(closeTree(summary, durationMs, "failure"))),
    settleInterrupt: (summary, durationMs) =>
      failRunning(summary).pipe(Effect.andThen(closeTree(summary, durationMs, "interrupted"))),
    close: closeTree,
  };
};

export const runWithTaskTree = <A, E, R>(
  tree: TaskTreeController,
  work: (tree: TaskTreeController) => Effect.Effect<A, E, R>,
  summaries: TaskTreeSummaries<A>,
): Effect.Effect<A, E, R> =>
  tree.start.pipe(
    Effect.andThen(work(tree)),
    Effect.onExit((exit) =>
      Exit.isSuccess(exit)
        ? tree.settleSuccess(summaries.success(exit.value))
        : Cause.hasInterruptsOnly(exit.cause)
          ? tree.settleInterrupt(summaries.interrupt)
          : tree.settleFailure(summaries.failure),
    ),
  );
