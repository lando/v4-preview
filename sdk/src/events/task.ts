import { Schema } from "effect";

import { AbsolutePath } from "../schema/primitives.ts";
import { Timestamp } from "./_shared.ts";

const TaskTreeChild = Schema.Struct({
  id: Schema.String.annotate({
    description: "Task id that this child's later task.start, task.complete, and task.fail events carry.",
  }),
  label: Schema.String.annotate({
    description: "Display label for the child, shown while it is still pending.",
  }),
});
export type TaskTreeChild = typeof TaskTreeChild.Type;

export const TaskTreeStartEvent = Schema.TaggedStruct("task.tree.start", {
  parentId: Schema.String,
  label: Schema.String,
  children: Schema.Array(TaskTreeChild).annotate({
    description: "Children the tree declares, in display order, before any of them starts.",
  }),
  mode: Schema.optional(Schema.Literals(["list", "grid"])),
  timestamp: Timestamp,
}).annotate({
  description:
    "Declares a group of pending child tasks in display order, with a parent identifier, label and optional list or grid presentation mode.",
});
export type TaskTreeStartEvent = typeof TaskTreeStartEvent.Type;

export const TaskStartEvent = Schema.TaggedStruct("task.start", {
  taskId: Schema.String,
  parentId: Schema.optional(Schema.String),
  label: Schema.String,
  transcriptPath: Schema.optional(AbsolutePath),
  timestamp: Timestamp,
}).annotate({
  description:
    "Announces that a task has started, with its identifier, label and optional parent task and transcript path.",
});
export type TaskStartEvent = typeof TaskStartEvent.Type;

/**
 * Streaming output for a single task. `line` is already
 * redacted by the publisher.
 */
export const TaskDetailEvent = Schema.TaggedStruct("task.detail", {
  taskId: Schema.String,
  stream: Schema.Literals(["stdout", "stderr"]),
  line: Schema.String,
  timestamp: Timestamp,
}).annotate({
  description:
    "One line of task output for the renderer's streaming tail. The publisher redacts the text before publishing.",
});
export type TaskDetailEvent = typeof TaskDetailEvent.Type;

/**
 * Renderer-emitted TTY input event published when the user expands a focused
 * task to its full streaming tail. Emitted by the renderer, never by callers.
 */
export const TaskDetailExpandEvent = Schema.TaggedStruct("task.detail.expand", {
  taskId: Schema.String,
  timestamp: Timestamp,
}).annotate({
  description:
    "Renderer-published notification that the user expanded a focused task to show its full streaming tail.",
});
export type TaskDetailExpandEvent = typeof TaskDetailExpandEvent.Type;

/**
 * Renderer-emitted TTY input event published when the user collapses an
 * expanded task back to the bounded tail. Emitted by the renderer, never by callers.
 */
export const TaskDetailCollapseEvent = Schema.TaggedStruct("task.detail.collapse", {
  taskId: Schema.String,
  timestamp: Timestamp,
}).annotate({
  description:
    "Renderer-published notification that the user collapsed an expanded task back to its bounded streaming tail.",
});
export type TaskDetailCollapseEvent = typeof TaskDetailCollapseEvent.Type;

export const TaskCompleteEvent = Schema.TaggedStruct("task.complete", {
  taskId: Schema.String,
  summary: Schema.optional(Schema.String),
  disposition: Schema.optional(
    Schema.Literals(["cached", "skipped"]).annotate({
      description:
        "Whether the task reused a cached result or skipped its work. If the field is absent, no cached or skipped disposition was reported.",
    }),
  ),
  outcome: Schema.optional(
    Schema.Literals(["ok", "warn", "info"]).annotate({
      description:
        "Whether the task finished cleanly (ok), with warnings the reader should look at (warn), or with a neutral result the reader owns and that is neither success nor warning (info); absent means ok.",
    }),
  ),
  durationMs: Schema.optional(Schema.Number),
  timestamp: Timestamp,
}).annotate({
  description:
    "Reports task completion with an optional summary, elapsed time and outcome for clean, warning or neutral results.",
});
export type TaskCompleteEvent = typeof TaskCompleteEvent.Type;

export const TaskFailEvent = Schema.TaggedStruct("task.fail", {
  taskId: Schema.String,
  summary: Schema.optional(Schema.String),
  exitCode: Schema.optional(Schema.Number),
  remediation: Schema.optional(Schema.String),
  durationMs: Schema.optional(Schema.Number),
  timestamp: Timestamp,
}).annotate({
  description: "Reports task failure with optional summary, elapsed time, exit code and remediation text.",
});
export type TaskFailEvent = typeof TaskFailEvent.Type;

export const TaskTreeCompleteEvent = Schema.TaggedStruct("task.tree.complete", {
  parentId: Schema.String,
  summary: Schema.optional(Schema.String),
  succeeded: Schema.Number,
  failed: Schema.Number,
  durationMs: Schema.optional(Schema.Number),
  outcome: Schema.optional(Schema.Literals(["failure", "interrupted"])).annotate({
    description:
      "Set when the tree's work failed or was interrupted, even if no child failed; absent means the tree succeeded.",
  }),
  timestamp: Timestamp,
}).annotate({
  description:
    "Reports completion of task-tree work with child success and failure counts, optional summary and elapsed time, and an optional outcome for failure or interruption; absent means success.",
});
export type TaskTreeCompleteEvent = typeof TaskTreeCompleteEvent.Type;
