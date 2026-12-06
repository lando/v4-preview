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

/** A human result render: free text the boundary rescans, or a diagnostic report. */
export type RenderedResult = string | DiagnosticReport | undefined;
