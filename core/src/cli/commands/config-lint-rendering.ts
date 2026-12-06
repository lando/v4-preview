import { dirname, relative, sep } from "node:path";
import { type ConfigLintViolation, formatValidationIssuePath } from "@lando/sdk/schema";
import type { RedactComponent } from "../diagnostic-report";
import { escapeDiagnosticText } from "../diagnostic-text";

/** Each component is masked as complete text before escaping, so a registered value still matches. */
export const lintComponent =
  (redact: RedactComponent) =>
  (component: string): string =>
    escapeDiagnosticText(redact(component));

const formatPath = (path: ConfigLintViolation["path"], text: (component: string) => string): string => {
  const formatted = formatValidationIssuePath(path);
  return formatted.length === 0 ? "(root)" : text(formatted);
};

const renderViolation = (
  violation: ConfigLintViolation,
  landofilePath: string | undefined,
  redact: RedactComponent,
): string => {
  const text = lintComponent(redact);
  const where =
    violation.source?.layer === "script"
      ? text(
          landofilePath === undefined
            ? violation.source.file
            : // Same POSIX form as script help; the "at" line keeps the native absolute path.
              relative(dirname(landofilePath), violation.source.file).split(sep).join("/"),
        )
      : formatPath(violation.path, text);
  const lines = [`  ${where}: ${violation.severity} [${text(violation.rule)}] ${text(violation.message)}`];
  const scopeText = violation.scopes?.join(" and ") ?? "";
  const { source } = violation;
  if (source !== undefined) {
    const line = violation.line === undefined ? "" : `:${violation.line}`;
    const column =
      violation.line === undefined || violation.column === undefined ? "" : `:${violation.column}`;
    const authored = formatPath(source.path, text);
    const authoredText = authored === where || source.path.length === 0 ? "" : `, authored as ${authored}`;
    const details = scopeText.length === 0 ? `${source.layer} layer` : `${source.layer} layer; ${scopeText}`;
    const sourceFile = "file" in source ? source.file : undefined;
    if (sourceFile !== undefined)
      lines.push(`    at ${text(sourceFile)}${line}${column}${authoredText} (${details})`);
  } else if (scopeText.length > 0) {
    lines.push(`    scopes: ${scopeText}`);
  }
  for (const related of violation.related ?? []) {
    const relatedSource = related.source;
    const file =
      relatedSource !== undefined && "file" in relatedSource ? ` at ${text(relatedSource.file)}` : "";
    const layer = relatedSource === undefined ? "" : ` (${relatedSource.layer} layer)`;
    lines.push(`    related: ${formatPath(related.path, text)}${file}${layer}`);
  }
  if (violation.suggestion !== undefined) {
    // The whole suggestion is one component, so a quoted value that spans its lines stays masked.
    for (const [index, line] of redact(violation.suggestion).split("\n").entries()) {
      lines.push(`${index === 0 ? "    fix: " : "       | "}${escapeDiagnosticText(line)}`);
    }
  }
  return lines.join("\n");
};

export const renderConfigLintViolations = (
  violations: ReadonlyArray<ConfigLintViolation>,
  landofilePath: string | undefined,
  redact: RedactComponent,
): ReadonlyArray<string> => violations.map((violation) => renderViolation(violation, landofilePath, redact));
