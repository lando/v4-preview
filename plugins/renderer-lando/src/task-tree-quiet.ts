import type { LandoEvent } from "@lando/sdk/services";

import { isIdleCompletion } from "./task-tree-render.ts";
import { isTaskTreeStartEvent } from "./task-tree-tail.ts";

/**
 * Where the duration grammar switches from milliseconds to seconds. A tree that
 * reaches it is slow, and a slow tree is always narrated.
 */
export const SLOW_STEP_MS = 1_000;

/** How a finished tree is shown: every line, its completion line alone, or not at all. */
export type TreePresentation = "full" | "summary" | "hidden";

export type TreeNote =
  /** Not an event of an open tree, including a step event whose tree is unknown or already closed. */
  | { readonly kind: "none" }
  | { readonly kind: "opened"; readonly parentId: string }
  /** `quiet` is false once the owning tree can no longer finish as anything but `full`. */
  | { readonly kind: "child"; readonly parentId: string; readonly quiet: boolean }
  | { readonly kind: "closed"; readonly parentId: string; readonly presentation: TreePresentation };

interface OpenTree {
  /** Opened while Lando was making sure the global services another command needs are running. */
  readonly upkeep: boolean;
  /** That upkeep ran while this tree was open. */
  hostsUpkeep: boolean;
  /** A step wrote output, warned, failed, or a notice appeared: the reader needs the whole tree. */
  eventful: boolean;
  settled: number;
  /** Settled steps whose summary says they reused or skipped their work. */
  idle: number;
  /** Settled steps that reported no summary at all. */
  silent: number;
}

const NONE: TreeNote = { kind: "none" };

const stringField = (event: LandoEvent, key: string): string | undefined => {
  const value = Reflect.get(event, key);
  return typeof value === "string" ? value : undefined;
};

/** Vacuously true until a step settles, so a tree can stay quiet while its first step runs. */
const everyStepIdle = (tree: OpenTree): boolean => tree.idle === tree.settled;

/** The phase around the upkeep stays quiet only while its one line would lose no step's result. */
const mayStayQuiet = (tree: OpenTree): boolean =>
  !tree.eventful &&
  (tree.upkeep || everyStepIdle(tree) || (tree.hostsUpkeep && tree.idle + tree.silent === tree.settled));

const presentationOf = (tree: OpenTree, complete: LandoEvent): TreePresentation => {
  const { durationMs } = complete;
  const cleanAndFast =
    complete.outcome === undefined &&
    complete.failed === 0 &&
    typeof durationMs === "number" &&
    durationMs < SLOW_STEP_MS;
  if (!cleanAndFast || !mayStayQuiet(tree)) return "full";
  if (tree.upkeep || (tree.settled > 0 && everyStepIdle(tree))) return "hidden";
  return tree.hostsUpkeep ? "summary" : "full";
};

/**
 * Decides which task trees are worth narrating. Two kinds are not, when they finish cleanly in
 * under `SLOW_STEP_MS` without output: a tree whose every step reported cached or skipped work,
 * and a tree that only kept the global services running for a command that needs them. The tree
 * around that upkeep keeps its completion line alone when its own steps reported no result.
 * Every other tree is narrated in full.
 */
export class QuietTreeLedger {
  readonly #open = new Map<string, OpenTree>();
  readonly #owners = new Map<string, string>();
  #ensuringGlobals = false;

  observe(event: LandoEvent): TreeNote {
    switch (event._tag) {
      case "pre-global-start":
        if (event.triggeredBy !== "ensure-running") return NONE;
        this.#ensuringGlobals = true;
        for (const tree of this.#open.values()) tree.hostsUpkeep = true;
        return NONE;
      case "post-global-start":
        this.#ensuringGlobals = false;
        return NONE;
      case "task.tree.start": {
        if (!isTaskTreeStartEvent(event)) return NONE;
        const { parentId } = event;
        this.#open.set(parentId, {
          upkeep: this.#ensuringGlobals,
          hostsUpkeep: false,
          eventful: false,
          settled: 0,
          idle: 0,
          silent: 0,
        });
        for (const child of event.children) this.#owners.set(child.id, parentId);
        return { kind: "opened", parentId };
      }
      case "task.start": {
        const taskId = stringField(event, "taskId");
        const parentId = stringField(event, "parentId");
        if (taskId !== undefined && parentId !== undefined) this.#owners.set(taskId, parentId);
        return this.#child(event);
      }
      case "task.detail":
      case "task.fail":
        return this.#child(event, (tree) => {
          tree.eventful = true;
        });
      case "task.complete":
        return this.#child(event, (tree) => {
          const summary = stringField(event, "summary");
          tree.settled += 1;
          if (event.outcome === "warn" || event.outcome === "info") tree.eventful = true;
          else if (summary === undefined) tree.silent += 1;
          else if (isIdleCompletion(summary)) tree.idle += 1;
        });
      case "task.tree.complete": {
        const parentId = stringField(event, "parentId");
        if (parentId === undefined) return NONE;
        const tree = this.#open.get(parentId);
        this.#open.delete(parentId);
        // A failed ensure publishes no closing event, so a failed tree ends the upkeep too.
        if (event.outcome !== undefined) this.#ensuringGlobals = false;
        return {
          kind: "closed",
          parentId,
          presentation: tree === undefined ? "full" : presentationOf(tree, event),
        };
      }
      default:
        return NONE;
    }
  }

  /** A notice reached the reader: every open tree is its context and stays visible. */
  noteNotice(): void {
    for (const tree of this.#open.values()) tree.eventful = true;
  }

  #child(event: LandoEvent, record?: (tree: OpenTree) => void): TreeNote {
    const taskId = stringField(event, "taskId");
    const parentId = taskId === undefined ? undefined : this.#owners.get(taskId);
    const tree = parentId === undefined ? undefined : this.#open.get(parentId);
    if (parentId === undefined || tree === undefined) return NONE;
    record?.(tree);
    return { kind: "child", parentId, quiet: mayStayQuiet(tree) };
  }
}
