import { TaggedErrorJson, ValidationIssuePath, formatValidationIssuePath } from "@lando/sdk/schema";
import { Schema } from "effect";
import type { RedactComponent } from "./diagnostic-report";
import { formatStructuredIssue } from "./validation-issue-text";

export const formatDiagnosticPath = (value: unknown): string | undefined =>
  Schema.is(ValidationIssuePath)(value) ? formatValidationIssuePath(value) : undefined;

/** Aggregate failure members as text; `redact` masks each component before the block is composed. */
export const formatDiagnosticFailures = (value: unknown, redact: RedactComponent): string | undefined => {
  if (!Array.isArray(value)) return undefined;
  const lines: string[] = [];
  for (const member of value) {
    if (!Schema.is(TaggedErrorJson)(member)) continue;
    const source = member.source;
    const location = source !== null && typeof source === "object" ? source : {};
    const path =
      formatDiagnosticPath(member.path) ??
      formatDiagnosticPath(member.sourcePath) ??
      formatDiagnosticPath(Reflect.get(location, "path")) ??
      member.configPath;
    lines.push(`${path ? `${redact(path)}: ` : ""}${redact(member.message)}`);
    const file =
      Reflect.get(location, "file") ??
      member.file ??
      member.filePath ??
      member.sourceFile ??
      member.sourcePath;
    const line = Reflect.get(location, "line") ?? member.line;
    const column = Reflect.get(location, "column") ?? member.column;
    const layer = Reflect.get(location, "layer") ?? member.layer;
    if (typeof file === "string") {
      let position = redact(file);
      if (typeof line === "number") {
        position += `:${line}`;
        if (typeof column === "number") position += `:${column}`;
      }
      lines.push(`  at ${position}${typeof layer === "string" ? ` (${redact(layer)} layer)` : ""}`);
    }
    for (const issue of member.issues ?? []) {
      const text = formatStructuredIssue(issue, redact);
      if (text !== undefined) lines.push(`  ${text}`);
    }
    const nested = formatDiagnosticFailures(member.failures, redact);
    if (nested !== undefined) lines.push(nested);
    const outputTail = Reflect.get(member, "outputTail");
    if (typeof outputTail === "string" && outputTail.length > 0) {
      // Process output is one component, so a quoted value that spans its lines stays masked.
      for (const tailLine of redact(outputTail).split("\n")) lines.push(`  ${tailLine}`);
    }
    lines.push(`  ↳ ${redact(member.remediation)}`);
  }
  return lines.length === 0 ? undefined : lines.join("\n");
};
