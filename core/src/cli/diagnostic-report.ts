import type { CommandLoadError } from "@lando/engine/cache/command-index";
import { boundedDiagnosticSummary, projectToolingDiagnostic } from "@lando/sdk/command-result";
import { ValidationIssuePath, formatValidationIssuePath } from "@lando/sdk/schema";
import type { Redactor } from "@lando/sdk/secrets";
import type { UiDocument } from "@lando/sdk/ui";
import { Schema } from "effect";
import { isToolingDiagnostic } from "./tooling-unavailable";
import type { RenderContext, UiDocumentResult } from "./ui-render";

/**
 * Human text for structured diagnostics, redacted one component at a time.
 *
 * A diagnostic line reads `<path>: <message>`. Scanned as free text, a path
 * that ends in a secret-named key (`services.web.environment.API_TOKEN: ...`)
 * reads as a secret assignment and the redactor hides the message. So the
 * output boundary masks each component (path, message, suggestion, file, and
 * any plugin-supplied text, none of which is trusted to be value-free) as
 * complete text before Lando-authored labels join them, and does not rescan the
 * composed block.
 */

/** Masks one diagnostic component as complete text with the output boundary's redactor. */
export type RedactComponent = (component: string) => string;

/** A result rendered as structured diagnostics; the boundary composes it with its redactor. */
export interface DiagnosticReport {
  readonly _tag: "DiagnosticReport";
  readonly compose: (redact: RedactComponent) => string;
}

/**
 * A document serialized from the command's own result. The boundary encodes the result, masks it value by
 * value under the JSON envelope's policy, and does not rescan the text: read as free text, an escaped line
 * break in a quoted scalar becomes part of the secret before it and takes the next word with it.
 */
export interface ResultDocument {
  readonly _tag: "ResultDocument";
  /** Receives the masked result in its encoded form, and the redactor for text the result schema omits. */
  readonly serialize: (result: unknown, redact: RedactComponent) => string;
  /** The terminal panel, built from the same masked result; `serialize` is then its plain fallback. */
  readonly doc?: (result: unknown, redact: RedactComponent) => UiDocument;
}

/** The text `render` builds from the masked result, for a schema whose encoded and decoded forms are the same. */
export const maskedResultText = <A>(
  render: (result: A, ctx: RenderContext | undefined) => string,
  ctx: RenderContext | undefined,
): ResultDocument => ({
  _tag: "ResultDocument",
  serialize: (result) => {
    if (ctx === undefined) return render(result as A, undefined);
    const { redact: _alreadyMasked, ...paint } = ctx;
    return render(result as A, paint);
  },
});

/** A UI document whose plain fallback is serialized from the command's own result. */
export type ResultUiDocument = Omit<UiDocumentResult, "plain"> & { readonly plain: ResultDocument };

/** A human result render: free text the boundary rescans, a composed report or document, or a UI document. */
export type RenderedResult =
  | string
  | DiagnosticReport
  | ResultDocument
  | UiDocumentResult
  | ResultUiDocument
  | undefined;

export const formatDiagnosticPath = (value: unknown): string | undefined =>
  Schema.is(ValidationIssuePath)(value) ? formatValidationIssuePath(value) : undefined;

export const publishDiagnosticSummary = <
  A extends {
    readonly message: string;
    readonly remediation?: string;
  },
>(
  diagnostic: A,
  redactor: Pick<Redactor, "redactString">,
): A => ({
  ...diagnostic,
  message: boundedDiagnosticSummary(redactor.redactString(diagnostic.message), redactor),
  ...(diagnostic.remediation === undefined
    ? {}
    : { remediation: boundedDiagnosticSummary(redactor.redactString(diagnostic.remediation), redactor) }),
});

export const publishCommandDiagnostic = (
  diagnostic: CommandLoadError,
  redactor: Pick<Redactor, "redactString">,
): CommandLoadError =>
  isToolingDiagnostic(diagnostic)
    ? projectToolingDiagnostic(diagnostic, redactor)
    : publishDiagnosticSummary(diagnostic, redactor);

const ESC = String.fromCharCode(27);
const dimLine = (line: string): string => `${ESC}[2m${line}${ESC}[22m`;

/** Dim secondary diagnostic lines. Call only after redaction on a decorated lando surface. */
export const dimBugReportDetails = (text: string): string => {
  const lines = text.split("\n");
  const detailsStart = lines.findIndex((line) => line.startsWith("code: "));
  if (detailsStart === -1) return text;
  let additional = false;
  let additionalDetails = false;
  return lines
    .map((line, index) => {
      if (index >= detailsStart) return dimLine(line);
      if (/^(?:Rollback also failed|Cleanup also failed|Also failed) \(/u.test(line)) {
        additional = true;
        additionalDetails = false;
        return line;
      }
      // Details follow the remediation; a block without remediation stays undimmed.
      if (additional && line.startsWith("  ↳ ")) {
        additionalDetails = true;
        return line;
      }
      return additionalDetails ? dimLine(line) : line;
    })
    .join("\n");
};
