import type { RenderedResult } from "../../src/cli/diagnostic-report.ts";

/** A spec render's free text; a diagnostic report is a different render path and fails the test. */
export const renderedText = (rendered: RenderedResult): string | undefined => {
  if (typeof rendered === "object") throw new Error("Expected free text, got a diagnostic report.");
  return rendered;
};
