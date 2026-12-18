/**
 * Unified declarative UI document formatting for `@lando/renderer`.
 *
 * Commands and plugins build `@lando/sdk/ui` {@link UiDocument} values. On a
 * decorated `lando` TTY surface, {@link formatRailDocument} paints the
 * open-right pink rail; on plain/non-TTY surfaces, {@link formatPlainDocument}
 * emits clean undecorated text. Both redact arbitrary text and escape terminal
 * controls before paint.
 */

import { type UiDocument, expandUiNextCommands, redactUiDocument } from "@lando/sdk/ui";
import { escapeTerminalControls } from "./console-layout.ts";
import { terminalPalette } from "./palette.ts";
import { formatPreparedPlainDocument } from "./ui-plain.ts";
import { formatPreparedRailDocument } from "./ui-rail.ts";

export interface FormatUiDocumentOptions {
  readonly color?: boolean;
  readonly hyperlinks?: boolean;
  readonly columns?: number | undefined;
  /** Applied to arbitrary document text before paint so SGR is never redacted. */
  readonly redact?: ((text: string) => string) | undefined;
}

const prepareUiDocument = (doc: UiDocument, redact?: (text: string) => string): UiDocument =>
  expandUiNextCommands(
    redactUiDocument(doc, (text) => escapeTerminalControls(redact === undefined ? text : redact(text))),
  );

/** Paint a `UiDocument` in the unified open-right pink rail grammar. */
export const formatRailDocument = (doc: UiDocument, options: FormatUiDocumentOptions = {}): string =>
  formatPreparedRailDocument(prepareUiDocument(doc, options.redact), {
    palette: terminalPalette(options.color !== false),
    hyperlinks: options.hyperlinks !== false,
    columns: options.columns,
  });

/** Format a `UiDocument` as clean, undecorated plain text (no ANSI or rail chrome). */
export const formatPlainDocument = (
  doc: UiDocument,
  options: Pick<FormatUiDocumentOptions, "redact"> = {},
): string => formatPreparedPlainDocument(prepareUiDocument(doc, options.redact));
