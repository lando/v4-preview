/** `lando app:config:lint` result rendering. */
import { type ConfigLintResult, formatValidationIssuePath } from "@lando/sdk/schema";

import type { RedactComponent } from "../diagnostic-report";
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

/** Text lint report; `redact` masks each component before it joins the report's labels. */
export const renderConfigLintResult = (result: ConfigLintResult, redact: RedactComponent): string => {
  const text = lintComponent(redact);
  const findings = renderConfigLintViolations(result.violations, redact, result.landofile);
  const file = text(result.file);
  const fileCount = distinctViolationFiles(result);
  const spread = fileCount > 1 ? ` (across ${fileCount} files)` : "";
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
