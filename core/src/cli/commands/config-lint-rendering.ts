import { dirname, relative, sep } from "node:path";
import { escapeDiagnosticText, formatDiagnosticPaths } from "@lando/sdk/renderer";
import {
  type ConfigLintViolation,
  type ValidationIssueSource,
  formatValidationIssuePath,
} from "@lando/sdk/schema";
import type { RedactComponent } from "../diagnostic-report";

/** Each component is masked as complete text before escaping, so a registered value still matches. */
export const lintComponent =
  (redact: RedactComponent) =>
  (component: string): string =>
    escapeDiagnosticText(redact(component));

/** Only the text of an approval has lines of its own: any other message can quote a project's line break. */
export const lintMessage = (
  redact: RedactComponent,
  { rule, message }: Pick<ConfigLintViolation, "rule" | "message">,
  indent = "",
): string =>
  (rule === "landofile.host-access" ? message.split("\n") : [message])
    .map(lintComponent(redact))
    .join(`\n${indent}`);

const formatPath = (path: ConfigLintViolation["path"], text: (component: string) => string): string => {
  const formatted = formatValidationIssuePath(path);
  return formatted.length === 0 ? "(root)" : text(formatted);
};

const sourceLabel = (source: ValidationIssueSource, text: (component: string) => string): string =>
  source.layer === "recipe" ? `recipe ${text(source.recipe)}` : `${source.layer} layer`;

const renderViolation = (
  violation: ConfigLintViolation,
  redact: RedactComponent,
  landofilePath?: string,
): string => {
  const text = lintComponent(redact);
  const { source } = violation;
  const effective =
    source?.layer === "script"
      ? landofilePath === undefined
        ? source.file
        : relative(dirname(landofilePath), source.file).split(sep).join("/")
      : formatValidationIssuePath(violation.path);
  const { primary, authored } = formatDiagnosticPaths(
    effective,
    source && formatValidationIssuePath(source.path),
    violation.displayPath,
  );
  const where = primary === "" ? "(root)" : text(primary);
  const lines = [
    `  ${where}: ${violation.severity} [${text(violation.rule)}] ${lintMessage(redact, violation, "    ")}`,
  ];
  const scopeText = violation.scopes?.join(" and ") ?? "";
  if (source !== undefined) {
    const line = violation.line === undefined ? "" : `:${violation.line}`;
    const column =
      violation.line === undefined || violation.column === undefined ? "" : `:${violation.column}`;
    const authoredText = authored === undefined ? "" : `, authored as ${text(authored)}`;
    const details =
      scopeText.length === 0 ? sourceLabel(source, text) : `${sourceLabel(source, text)}; ${scopeText}`;
    const sourceFile = "file" in source ? source.file : undefined;
    if (sourceFile !== undefined)
      lines.push(`    at ${text(sourceFile)}${line}${column}${authoredText} (${details})`);
    else if (source.layer === "recipe")
      lines.push(
        `    in ${sourceLabel(source, text)}${authoredText}${scopeText.length === 0 ? "" : ` (${scopeText})`}`,
      );
  } else if (scopeText.length > 0) {
    lines.push(`    scopes: ${scopeText}`);
  }
  for (const related of violation.related ?? []) {
    const relatedSource = related.source;
    const relatedFile =
      relatedSource !== undefined && "file" in relatedSource ? relatedSource.file : undefined;
    const file = relatedFile === undefined ? "" : ` at ${text(relatedFile)}`;
    const layer = relatedSource === undefined ? "" : ` (${sourceLabel(relatedSource, text)})`;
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
  redact: RedactComponent,
  landofilePath?: string,
): ReadonlyArray<string> => violations.map((violation) => renderViolation(violation, redact, landofilePath));
