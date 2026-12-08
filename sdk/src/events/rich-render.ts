import { Schema } from "effect";

import { NotifyDesktopEvent } from "./notify.ts";

// ====
// Rich render events — schema surface for code/diff/markdown presentation.

/**
 * Structured code snippet. Bundled renderers emit verbatim text (optionally fenced);
 * rich TTY presentation is deferred.
 */
export const CodeSnippetEvent = Schema.TaggedStruct("code.snippet", {
  code: Schema.String.annotate({ description: "Source code text to render." }),
  language: Schema.optional(Schema.String).annotate({
    description: "Optional tree-sitter language id; plain text when absent or unknown.",
  }),
  path: Schema.optional(Schema.String).annotate({
    description: "Optional display-only origin path (already redacted by the publisher).",
  }),
  startLine: Schema.optional(
    Schema.Number.pipe(Schema.check(Schema.isInt()), Schema.check(Schema.isGreaterThan(0))),
  ).annotate({
    description: "Optional 1-based first line number for gutter numbering.",
  }),
  highlightLines: Schema.optional(
    Schema.Array(Schema.Number.pipe(Schema.check(Schema.isInt()), Schema.check(Schema.isGreaterThan(0)))),
  ).annotate({
    description: "Optional 1-based line numbers to highlight.",
  }),
}).annotate({
  description:
    "Request to present source text as a code snippet, with optional language, display path and line-number or highlight hints.",
});
export type CodeSnippetEvent = typeof CodeSnippetEvent.Type;

/**
 * Unified-diff render request. Emitters/renderers keep patch(1)-applicable
 * plain text; colorized hunks are deferred.
 */
export const DiffRenderEvent = Schema.TaggedStruct("diff.render", {
  unified: Schema.String.annotate({ description: "Standard unified-diff text." }),
  path: Schema.optional(Schema.String).annotate({
    description: "Optional display-only path for the diff.",
  }),
  language: Schema.optional(Schema.String).annotate({
    description: "Optional language hint for future syntax-aware presentation.",
  }),
}).annotate({
  description:
    "Request to present unified-diff text, with optional display path and language hint. The payload describes presentation, not application of the diff.",
});
export type DiffRenderEvent = typeof DiffRenderEvent.Type;

/**
 * Markdown block. Bundled renderers emit the source verbatim; terminal markdown is deferred.
 */
export const MarkdownBlockEvent = Schema.TaggedStruct("markdown.block", {
  markdown: Schema.String.annotate({ description: "Markdown source to render or pass through." }),
}).annotate({
  description: "Request to present Markdown source, which a renderer may pass through as text.",
});
export type MarkdownBlockEvent = typeof MarkdownBlockEvent.Type;

/**
 * Closed render-event vocabulary plugins may publish through
 * LandoPluginContext.events.publishRender. Includes rich content events and
 * notify.desktop.
 */
export const RenderEvent = Schema.Union([
  CodeSnippetEvent,
  DiffRenderEvent,
  MarkdownBlockEvent,
  NotifyDesktopEvent,
]).annotate({
  description:
    "Closed vocabulary of plugin render requests for code snippets, unified diffs, Markdown blocks and desktop notifications.",
});
export type RenderEvent = typeof RenderEvent.Type;
