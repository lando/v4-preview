/** `lando app:config:lint` result rendering. */
import { dirname, relative, sep } from "node:path";
import { escapeDiagnosticText, formatDiagnosticPaths } from "@lando/sdk/renderer";
import {
  type ConfigLintResult,
  type ConfigLintViolation,
  type ValidationIssueSource,
  formatValidationIssuePath,
} from "@lando/sdk/schema";
import {
  type UiField,
  type UiRow,
  type UiSection,
  type UiTone,
  uiDocument,
  uiKv,
  uiRows,
  uiSection,
  worstUiTone,
} from "@lando/sdk/ui";

import type { RedactComponent } from "../diagnostic-report";
import { type RenderContext, isDecoratedContext, renderUiResult } from "../renderer-boundary";
import { lintComponent, renderConfigLintViolations } from "./config-lint-rendering";

const distinctViolationFiles = (result: ConfigLintResult): number => {
  const files = new Set<string>();
  for (const violation of result.violations) {
    const source = violation.source;
    files.add(
      source !== undefined && "file" in source && source.file !== undefined ? source.file : result.landofile,
    );
  }
  return files.size;
};

const severityTone = (severity: ConfigLintViolation["severity"]): UiTone =>
  severity === "error" ? "error" : severity === "warning" ? "warn" : "info";

const sourceLabel = (source: ValidationIssueSource, text: (component: string) => string): string =>
  source.layer === "recipe" ? `recipe ${text(source.recipe)}` : `${source.layer} layer`;

const violationRow = (
  violation: ConfigLintViolation,
  redact: RedactComponent,
  landofilePath?: string,
): UiRow => {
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
  const fields: UiField[] = [];
  const scopeText = violation.scopes?.join(" and ") ?? "";
  if (source !== undefined) {
    const line = violation.line === undefined ? "" : `:${violation.line}`;
    const column =
      violation.line === undefined || violation.column === undefined ? "" : `:${violation.column}`;
    const authoredText = authored === undefined ? "" : `, authored as ${text(authored)}`;
    const details =
      scopeText.length === 0 ? sourceLabel(source, text) : `${sourceLabel(source, text)}; ${scopeText}`;
    const sourceFile = "file" in source ? source.file : undefined;
    if (sourceFile !== undefined) {
      fields.push({ label: "at", value: `${text(sourceFile)}${line}${column}${authoredText} (${details})` });
    } else if (source.layer === "recipe") {
      fields.push({
        label: "in",
        value: `${sourceLabel(source, text)}${authoredText}${scopeText.length === 0 ? "" : ` (${scopeText})`}`,
      });
    }
  } else if (scopeText.length > 0) {
    fields.push({ label: "scopes", value: scopeText });
  }
  for (const related of violation.related ?? []) {
    const relatedSource = related.source;
    const relatedFile =
      relatedSource !== undefined && "file" in relatedSource ? relatedSource.file : undefined;
    const formattedPath = formatValidationIssuePath(related.path);
    const pathText = formattedPath.length === 0 ? "(root)" : text(formattedPath);
    const file = relatedFile === undefined ? "" : ` at ${text(relatedFile)}`;
    const layer = relatedSource === undefined ? "" : ` (${sourceLabel(relatedSource, text)})`;
    fields.push({ label: "related", value: `${pathText}${file}${layer}` });
  }
  const remedy =
    violation.suggestion === undefined
      ? undefined
      : redact(violation.suggestion)
          .split("\n")
          .map((line) => escapeDiagnosticText(line))
          .join("\n");
  return {
    label: where,
    tone: severityTone(violation.severity),
    value: `[${text(violation.rule)}] ${text(violation.message)}`,
    ...(fields.length === 0 ? {} : { fields, fieldLayout: "aligned" as const }),
    ...(remedy === undefined ? {} : { remedy }),
  };
};

/** Structured lint rows and skipped checks, with every component redacted before joining labels. */
export const buildConfigLintBlocks = (
  result: ConfigLintResult,
  redact: RedactComponent,
): {
  readonly rows: ReadonlyArray<UiRow>;
  readonly skipped: ReadonlyArray<UiRow>;
} => {
  const text = lintComponent(redact);
  const rows = result.violations.map((violation) => violationRow(violation, redact, result.landofile));
  const skipped = (result.skipped ?? []).map(({ stage, path, message }) => ({
    label: stage,
    tone: "skipped" as const,
    value: `${path === undefined ? "" : `[${text(formatValidationIssuePath(path))}] `}${text(message)}`,
  }));
  return { rows, skipped };
};

/** Text lint report; `redact` masks each component before it joins the report's labels. */
export const renderConfigLintResult = (
  result: ConfigLintResult,
  redact: RedactComponent,
  ctx?: RenderContext,
): string => {
  const text = lintComponent(redact);
  const file = text(result.file);
  const fileCount = distinctViolationFiles(result);
  const spread = fileCount > 1 ? ` (across ${fileCount} files)` : "";

  if (isDecoratedContext(ctx)) {
    const { rows, skipped } = buildConfigLintBlocks(result, redact);
    const sections: UiSection[] =
      skipped.length === 0 ? [] : [uiSection("Not checked", [uiRows(skipped)], { tone: "warn" })];
    const tone = rows.length === 0 ? "ok" : worstUiTone(rows.map((row) => row.tone ?? "info"));
    const countLabel =
      rows.length === 0 ? "0 findings" : `${rows.length} finding${rows.length === 1 ? "" : "s"}${spread}`;
    const { redact: _skipDoubleRedact, ...paintCtx } = ctx ?? {};
    return renderUiResult(
      uiDocument({
        title: rows.length === 0 ? "Config lint passed" : "Config lint findings",
        tone,
        blocks: [uiKv([{ label: "File", value: file }]), uiRows(rows, { empty: "No config lint findings." })],
        ...(sections.length === 0 ? {} : { sections }),
        footer: countLabel,
      }),
      ctx === undefined ? undefined : (paintCtx as RenderContext),
    );
  }

  const findings = renderConfigLintViolations(result.violations, redact, result.landofile);
  const header =
    findings.length === 0
      ? `${file}: no config lint findings.`
      : `${file}: ${findings.length} config lint finding${findings.length === 1 ? "" : "s"}${spread}.`;
  const skips = (result.skipped ?? []).map(
    ({ stage, path, message }) =>
      `  ${stage}${path === undefined ? "" : ` [${text(formatValidationIssuePath(path))}]`}: ${text(message)}`,
  );
  return [header, ...findings, ...(skips.length === 0 ? [] : ["", "Not checked:", ...skips])].join("\n");
};
