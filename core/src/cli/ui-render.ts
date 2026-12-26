import { type FormatUiDocumentOptions, formatPlainDocument, formatRailDocument } from "@lando/renderer/ui";
import { streamStyle } from "@lando/sdk/renderer";
import type { ColorMode } from "@lando/sdk/schema";
import type { UiDocument } from "@lando/sdk/ui";
import type { ResultFormat } from "./format-flags";
import type { RendererMode } from "./renderer-selection";

/** The terminal facts a human result renderer paints for. */
export interface RenderContext {
  readonly mode: RendererMode;
  readonly format: ResultFormat;
  readonly columns: number | undefined;
  readonly isTTY: boolean;
  readonly routerDefaultDomain?: string;
  readonly colorMode: ColorMode;
  /** Exact-value redactor for summary fields; apply before paint, never after. */
  readonly redact?: (text: string) => string;
}

/** A declarative UI document the terminal boundary paints through `Renderer.output.document`. */
export interface UiDocumentResult {
  readonly _tag: "UiDocument";
  readonly doc: UiDocument;
  readonly plain?: string | (() => string);
  readonly leadingNewline?: boolean;
}

export const isDecoratedContext = (ctx?: RenderContext): boolean =>
  ctx?.mode === "lando" &&
  ctx.format !== "json" &&
  ctx.format !== "yaml" &&
  ctx.format !== "ndjson" &&
  streamStyle(ctx.isTTY, ctx.colorMode).styled;

/**
 * OSC 8 wraps existing labels only in the default `lando` renderer on a TTY
 * whose color mode is not `never`. `--renderer=plain` advertises
 * `color: false`, so it stays escape-free.
 */
export const contextAllowsHyperlinks = (ctx?: RenderContext): boolean =>
  ctx?.mode === "lando" && ctx.isTTY && ctx.colorMode !== "never";

/** Columns, color, hyperlink, and before-paint redactor options for {@link formatRailDocument}. */
const uiPaintOptions = (ctx?: RenderContext): FormatUiDocumentOptions => ({
  color: ctx === undefined || streamStyle(ctx.isTTY, ctx.colorMode).color,
  hyperlinks: contextAllowsHyperlinks(ctx),
  ...(ctx?.columns === undefined ? {} : { columns: ctx.columns }),
  ...(ctx?.redact === undefined ? {} : { redact: ctx.redact }),
});

/**
 * Build a declarative {@link UiDocumentResult} so the terminal boundary paints
 * it through `Renderer.output.document` (with before-paint redaction) on
 * decorated or custom renderers, or falls back to `plain` on plain/non-TTY.
 */
export const uiDocumentResult = (
  doc: UiDocument,
  plain?: string | (() => string),
  options?: { readonly leadingNewline?: boolean },
): UiDocumentResult => ({
  _tag: "UiDocument",
  doc,
  ...(plain === undefined ? {} : { plain }),
  ...(options?.leadingNewline === true ? { leadingNewline: true } : {}),
});

/**
 * Render a declarative {@link UiDocument} for a built-in command: paints the
 * unified open-right pink rail on decorated streams, or falls back to an
 * explicit plain formatter (or {@link formatPlainDocument}) on plain/non-TTY.
 */
export const renderUiResult = (
  doc: UiDocument,
  ctx: RenderContext | undefined,
  plain?: string | (() => string),
  options?: { readonly leadingNewline?: boolean },
): string => {
  if (isDecoratedContext(ctx)) {
    const rendered = formatRailDocument(doc, uiPaintOptions(ctx));
    return options?.leadingNewline === true ? `\n${rendered}` : rendered;
  }
  if (plain !== undefined) return typeof plain === "function" ? plain() : plain;
  return formatPlainDocument(doc, ctx?.redact === undefined ? {} : { redact: ctx.redact });
};

/** Materialize either a declarative {@link UiDocumentResult} or a plain string for direct string callers. */
export const renderDocumentOrText = (result: UiDocumentResult | string, ctx?: RenderContext): string =>
  typeof result === "string"
    ? result
    : renderUiResult(result.doc, ctx, result.plain, {
        ...(result.leadingNewline === true ? { leadingNewline: true } : {}),
      });
