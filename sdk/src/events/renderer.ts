import { Schema } from "effect";

import { Timestamp } from "./_shared.ts";

export const PaintBannerEvent = Schema.TaggedStruct("paint.banner", {
  banner: Schema.String,
  timestamp: Timestamp,
}).annotate({
  description:
    "Presentation record for banner text and its timestamp, not a request for the renderer to print another banner.",
});
export type PaintBannerEvent = typeof PaintBannerEvent.Type;

export {
  CommandInvocationCorrelation,
  type CommandInvocationCorrelation as CommandInvocationCorrelationType,
  NotifyDesktopEvent,
  type NotifyDesktopEvent as NotifyDesktopEventType,
} from "./notify.ts";

export {
  CodeSnippetEvent,
  type CodeSnippetEvent as CodeSnippetEventType,
  DiffRenderEvent,
  type DiffRenderEvent as DiffRenderEventType,
  MarkdownBlockEvent,
  type MarkdownBlockEvent as MarkdownBlockEventType,
  RenderEvent,
  type RenderEvent as RenderEventType,
} from "./rich-render.ts";
