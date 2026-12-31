import type { AbsolutePath } from "@lando/sdk/schema";
import type { LandoEvent } from "@lando/sdk/services";

import { aggregateRenderState } from "./task-tree-aggregate.ts";
import { TaskTreeAnimationController } from "./task-tree-animation.ts";
import { occurrenceTaskId, parseOccurrenceTaskId, rawEventTaskId } from "./task-tree-occurrence.ts";
import { provisionalTitleFrame } from "./task-tree-provisional.ts";
import { renderLogicalFrame, renderTreeFrame } from "./task-tree-render.ts";
import {
  type TaskTreeInteractionModel,
  TaskTreeViewModel,
  type TaskTreeViewModelOptions,
  isTaskTreeStartEvent,
} from "./task-tree-tail.ts";

interface TaskTreeCollectionOutput {
  readonly render: () => void;
  readonly requestLive: () => void;
  readonly dropLive: () => void;
}

interface TaskTreeEntry {
  readonly viewModel: TaskTreeViewModel;
  readonly animation: TaskTreeAnimationController;
}

const stringField = (event: LandoEvent, key: string): string | undefined => {
  const value = Reflect.get(event, key);
  return typeof value === "string" ? value : undefined;
};

export interface TaskTreeConsumeResult {
  readonly completedLines: ReadonlyArray<string>;
}

export class TaskTreeCollection implements TaskTreeInteractionModel {
  readonly #entries = new Map<string, TaskTreeEntry>();
  readonly #taskOwners = new Map<string, string>();
  readonly #fallback: TaskTreeViewModel;
  readonly #viewModelOptions: TaskTreeViewModelOptions;
  readonly #output: TaskTreeCollectionOutput;
  #selectedParentId: string | undefined;
  #footerVisible = false;
  #expandedCompletion: TaskTreeViewModel | undefined;
  #sessionCommandId: string | undefined;

  constructor(options: TaskTreeViewModelOptions, output: TaskTreeCollectionOutput) {
    this.#viewModelOptions = options;
    this.#fallback = new TaskTreeViewModel(options);
    this.#output = output;
  }

  openSession(commandId: string): void {
    this.#sessionCommandId = commandId;
    this.#footerVisible = true;
    for (const entry of this.#entries.values()) entry.animation.setVisible(true);
  }

  /** The frame the session leaves behind: empty when every tree it ran was retired. */
  closeSession(): ReadonlyArray<string> {
    const commandId = this.#sessionCommandId;
    this.#sessionCommandId = undefined;
    this.#footerVisible = false;
    if (commandId === undefined) return this.#selectedModel().treeFrameLines();
    if (this.#entries.size === 0) return [];
    return renderTreeFrame(this.#aggregateState(commandId), this.#viewModelOptions.color);
  }

  /**
   * Drops a finished tree that is not worth keeping, as if it had never started. A tree the
   * reader expanded stays. Returns whether the tree was dropped.
   */
  retire(parentId: string): boolean {
    const entry = this.#entries.get(parentId);
    if (entry === undefined || entry.viewModel.expandedTaskId !== undefined) return false;
    entry.animation.dispose();
    this.#entries.delete(parentId);
    for (const [taskId, owner] of this.#taskOwners) {
      if (owner === parentId) this.#taskOwners.delete(taskId);
    }
    if (this.#selectedParentId === parentId) this.#selectedParentId = [...this.#entries.keys()].at(-1);
    // Removing a quiet tree must not repaint a previous block already in scrollback.
    const selected = this.#selectedEntry()?.viewModel;
    this.#footerVisible =
      this.#sessionCommandId !== undefined ||
      (selected !== undefined &&
        (!selected.renderState().tree?.done || selected.expandedTaskId !== undefined));
    return true;
  }

  consume(event: LandoEvent): TaskTreeConsumeResult {
    if (isTaskTreeStartEvent(event)) {
      const entry = this.#startTree(event.parentId);
      for (const child of event.children) this.#taskOwners.set(child.id, event.parentId);
      entry.viewModel.apply(event);
      entry.animation.consume(event);
      this.#select(event.parentId);
      this.#footerVisible = true;
      return { completedLines: this.takeExpandedCompletion() };
    }

    const entry = this.#entryFor(event);
    if (entry === undefined) return { completedLines: [] };
    const taskId = stringField(event, "taskId");
    if (event._tag === "task.start" && taskId !== undefined) {
      this.#taskOwners.set(taskId, this.#parentIdFor(entry));
    }
    entry.viewModel.apply(event);
    entry.animation.consume(event);
    if (event._tag !== "task.tree.complete") {
      if (entry === this.#selectedEntry() || this.#sessionCommandId !== undefined) this.#footerVisible = true;
      return { completedLines: [] };
    }
    if (this.#sessionCommandId !== undefined) {
      this.#footerVisible = true;
      return { completedLines: [] };
    }
    if (entry === this.#selectedEntry()) {
      if (entry.viewModel.expandedTaskId !== undefined) {
        this.#expandedCompletion = entry.viewModel;
        return { completedLines: [] };
      }
      // Previous trees remain available to Tab, but do not keep this block live.
      this.#footerVisible = false;
    }
    return { completedLines: entry.viewModel.treeFrameLines() };
  }

  /** Release only the summary when a new tree or shutdown replaces an expanded tail. */
  takeExpandedCompletion(): ReadonlyArray<string> {
    const pending = this.#expandedCompletion;
    this.#expandedCompletion = undefined;
    pending?.collapse();
    return pending?.treeFrameLines() ?? [];
  }

  frameLines(): ReadonlyArray<string> {
    if (!this.#footerVisible) return [];
    const commandId = this.#sessionCommandId;
    if (commandId === undefined) return this.#selectedModel().frameLines();
    // With every tree so far retired, only the command's title is left to show.
    if (this.#entries.size === 0) return provisionalTitleFrame(commandId, this.#viewModelOptions.color);
    return renderLogicalFrame(this.#aggregateState(commandId), this.#viewModelOptions.color);
  }

  get expandedTaskId(): string | undefined {
    if (this.#sessionCommandId === undefined) return this.#selectedModel().expandedTaskId;
    for (const [parentId, entry] of this.#entries) {
      const raw = entry.viewModel.expandedTaskId;
      if (raw !== undefined) return occurrenceTaskId(parentId, raw);
    }
    return undefined;
  }

  eventTaskId(internalId: string): string {
    return rawEventTaskId(internalId);
  }

  focusableTaskIds(): ReadonlyArray<string> {
    if (this.#sessionCommandId === undefined) return this.#selectedModel().focusableTaskIds();
    return [...this.#entries].flatMap(([parentId, entry]) =>
      entry.viewModel.focusableTaskIds().map((taskId) => occurrenceTaskId(parentId, taskId)),
    );
  }

  transcriptPathFor(taskId: string): AbsolutePath | undefined {
    const resolved = this.#resolveTask(taskId);
    return resolved.model.transcriptPathFor(resolved.rawTaskId);
  }

  canExpandTask(taskId: string): boolean {
    const resolved = this.#resolveTask(taskId);
    return resolved.model.canExpandTask(resolved.rawTaskId);
  }

  expandTask(taskId: string): void {
    const resolved = this.#resolveTask(taskId);
    for (const entry of this.#entries.values()) {
      if (entry.viewModel !== resolved.model) entry.viewModel.collapse();
    }
    if (this.#fallback !== resolved.model) this.#fallback.collapse();
    if (resolved.parentId !== undefined) this.#select(resolved.parentId);
    const model = resolved.model;
    model.expandTask(resolved.rawTaskId);
    if (model.expandedTaskId === resolved.rawTaskId) this.#footerVisible = true;
  }

  setExpandedTranscript(taskId: string, lines: ReadonlyArray<string>): boolean {
    const resolved = this.#resolveTask(taskId);
    return resolved.model.setExpandedTranscript(resolved.rawTaskId, lines);
  }

  expandedLineBudget(): number {
    return this.#selectedModel().expandedLineBudget();
  }

  collapse(): void {
    for (const entry of this.#entries.values()) entry.viewModel.collapse();
    this.#fallback.collapse();
    if (this.#selectedEntry() !== undefined || this.#sessionCommandId !== undefined)
      this.#footerVisible = true;
  }

  cycleTree(): boolean {
    if (this.#entries.size < 2) return false;
    const parentIds = [...this.#entries.keys()];
    const currentIndex =
      this.#selectedParentId === undefined ? -1 : parentIds.indexOf(this.#selectedParentId);
    const nextParentId = parentIds[(currentIndex + 1) % parentIds.length];
    if (nextParentId === undefined) return false;
    this.#select(nextParentId);
    this.#footerVisible = true;
    return true;
  }

  dispose(): void {
    for (const entry of this.#entries.values()) entry.animation.dispose();
  }

  #aggregateState(commandId: string) {
    return aggregateRenderState(
      commandId,
      [...this.#entries].map(([parentId, entry]) => ({
        parentId,
        state: entry.viewModel.renderState(),
      })),
    );
  }

  #startTree(parentId: string): TaskTreeEntry {
    const previous = this.#entries.get(parentId);
    if (previous !== undefined) {
      previous.animation.dispose();
      for (const [taskId, owner] of this.#taskOwners) {
        if (owner === parentId) this.#taskOwners.delete(taskId);
      }
    }
    const viewModel = new TaskTreeViewModel(this.#viewModelOptions);
    const animation = new TaskTreeAnimationController(viewModel, this.#output);
    const entry = { viewModel, animation } satisfies TaskTreeEntry;
    this.#entries.set(parentId, entry);
    if (this.#sessionCommandId !== undefined) animation.setVisible(true);
    return entry;
  }

  #entryFor(event: LandoEvent): TaskTreeEntry | undefined {
    switch (event._tag) {
      case "task.tree.complete":
        return this.#entries.get(stringField(event, "parentId") ?? "");
      case "task.start": {
        const taskId = stringField(event, "taskId");
        const parentId = stringField(event, "parentId");
        if (parentId !== undefined) return this.#entries.get(parentId);
        const inferredParentId = taskId === undefined ? "" : (this.#taskOwners.get(taskId) ?? "");
        return this.#entries.get(inferredParentId) ?? this.#selectedEntry();
      }
      case "task.detail":
      case "task.complete":
      case "task.fail": {
        const taskId = stringField(event, "taskId");
        return this.#entries.get(taskId === undefined ? "" : (this.#taskOwners.get(taskId) ?? ""));
      }
      default:
        return undefined;
    }
  }

  #select(parentId: string): void {
    if (parentId === this.#selectedParentId) return;
    if (this.#sessionCommandId === undefined) this.#selectedEntry()?.animation.setVisible(false);
    this.#selectedParentId = parentId;
    this.#selectedEntry()?.animation.setVisible(true);
  }

  #selectedEntry(): TaskTreeEntry | undefined {
    return this.#selectedParentId === undefined ? undefined : this.#entries.get(this.#selectedParentId);
  }

  #selectedModel(): TaskTreeViewModel {
    return this.#selectedEntry()?.viewModel ?? this.#fallback;
  }

  #resolveTask(taskId: string): {
    readonly parentId: string | undefined;
    readonly rawTaskId: string;
    readonly model: TaskTreeViewModel;
  } {
    const parsed = parseOccurrenceTaskId(taskId);
    if (parsed !== undefined) {
      return {
        parentId: parsed.parentId,
        rawTaskId: parsed.rawTaskId,
        model: this.#entries.get(parsed.parentId)?.viewModel ?? this.#fallback,
      };
    }
    const owner = this.#taskOwners.get(taskId);
    return {
      parentId: owner,
      rawTaskId: taskId,
      model:
        owner === undefined ? this.#selectedModel() : (this.#entries.get(owner)?.viewModel ?? this.#fallback),
    };
  }

  #parentIdFor(target: TaskTreeEntry): string {
    for (const [parentId, entry] of this.#entries) {
      if (entry === target) return parentId;
    }
    return "";
  }
}
