import type { FormatSummaryOptions } from "@lando/renderer/summary";
import { streamStyle } from "@lando/sdk/renderer";
import type { ColorMode } from "@lando/sdk/schema";
import type { ResultFormat } from "./format-flags";
import type { RendererMode } from "./renderer-selection";

/** The terminal facts a human result renderer paints for. */
export interface RenderContext {
  readonly mode: RendererMode;
  readonly format: ResultFormat;
  readonly columns: number | undefined;
  readonly isTTY: boolean;
  readonly proxyDefaultDomain?: string;
  readonly colorMode: ColorMode;
  /** Exact-value redactor for summary fields; apply before paint, never after. */
  readonly redact?: (text: string) => string;
}

export const isDecoratedContext = (ctx?: RenderContext): boolean =>
  ctx?.mode === "lando" && streamStyle(ctx.isTTY, ctx.colorMode).styled;

/**
 * OSC 8 wraps existing labels only in the default `lando` renderer on a TTY
 * whose color mode is not `never`. `--renderer=plain` advertises
 * `color: false`, so it stays escape-free.
 */
export const contextAllowsHyperlinks = (ctx?: RenderContext): boolean =>
  ctx?.mode === "lando" && ctx.isTTY && ctx.colorMode !== "never";

/** Columns + before-paint redactor for {@link formatSummary}. */
export const summaryPaintOptions = (ctx?: RenderContext): FormatSummaryOptions => ({
  color: ctx === undefined || streamStyle(ctx.isTTY, ctx.colorMode).color,
  hyperlinks: contextAllowsHyperlinks(ctx),
  ...(ctx?.columns === undefined ? {} : { columns: ctx.columns }),
  ...(ctx?.redact === undefined ? {} : { redact: ctx.redact }),
});
