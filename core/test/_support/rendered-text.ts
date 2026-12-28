import type { RenderedResult } from "../../src/cli/diagnostic-report.ts";
import { type RenderContext, renderUiResult } from "../../src/cli/renderer-boundary.ts";

/** A spec render's free text (or materialized UI document); a diagnostic report fails the test. */
export const renderedText = (rendered: RenderedResult, ctx?: RenderContext): string | undefined => {
  if (rendered === undefined || typeof rendered === "string") return rendered;
  if (rendered._tag === "UiDocument") {
    if (typeof rendered.plain === "object") throw new Error("Expected plain text, got a result document.");
    return renderUiResult(rendered.doc, ctx, rendered.plain, {
      ...(rendered.leadingNewline === true ? { leadingNewline: true } : {}),
    });
  }
  throw new Error("Expected free text, got a diagnostic report.");
};
