import { containsExpressionOpener } from "@lando/sdk/expressions";
import { decideAuthoredValue } from "@lando/sdk/landofile/execution-sites";
import type { ConfigLintViolation, ValidationIssueSource } from "@lando/sdk/schema";
import { authoredStrings } from "./lint-authored-literals.ts";
import { loadIssueFinding } from "./lint-load-findings.ts";
import { refusesOnlyLoadHelpers } from "./load-expression.ts";
import { refusedValueError } from "./load-expression-refusal.ts";
import {
  acceptsImport,
  assignmentAt,
  containsContextPath,
  containsLoad,
  templateExpression,
} from "./load-expression-shape.ts";
import type { RecordedLoadFailure } from "./load-failures.ts";
import { assignmentNameIssue } from "./normalize-environment-sites.ts";
import type { SourceDocument } from "./provenance.ts";

// Selection skips variant payloads and can discard unkeyable assignments. Check those
// expressions in the fragment without executing them or relying on a schema failure.
export const deferredExpressions = (source: SourceDocument) => {
  const issues: ConfigLintViolation[] = [];
  const assignmentValueFindings: ConfigLintViolation[] = [];
  for (const { path, value } of authoredStrings(source.document)) {
    if (!containsExpressionOpener(value)) continue;
    const variant = path[0] === "variants" && typeof path[1] === "number" && path[2] === "config";
    const assignment = assignmentAt(value, path);
    const invalidName = assignment?.entry.kind === "invalid";
    if (invalidName)
      issues.push({ ...assignmentNameIssue(assignment.syntax, value), path, severity: "error" });
    else if (!variant && assignment?.entry.kind !== "bare") continue;
    const decision = decideAuthoredValue(value, path, {
      filePath: source.file,
      loads: true,
      document: source.document,
    });
    if (decision._tag !== "Refused") continue;
    const { refusal, parsed } = decision;
    if (!invalidName && !variant && refusal.reason !== "key-expression") continue;
    if (refusal.reason === "expression" && parsed && refusal.causes.every(refusesOnlyLoadHelpers)) {
      const expression = templateExpression(parsed.template);
      if (expression && containsLoad(expression) && !containsContextPath(expression)) {
        if (
          !invalidName &&
          expression.kind === "Call" &&
          expression.callee === "import" &&
          !acceptsImport(path)
        )
          issues.push({
            path,
            rule: "landofile.load",
            severity: "error",
            reason: "LandofileImportRefMisuseError",
            message: "import() is not accepted here.",
            suggestion:
              "Use load() for plain values, or move import() into the services.<name>.tls.ca.certs list.",
          });
        continue;
      }
    }
    const findings = invalidName ? assignmentValueFindings : issues;
    if (refusal.reason === "deferred-scope") {
      findings.push({
        path,
        rule: "landofile.load",
        reason: "NotImplementedError",
        severity: "error",
        message: refusal.message,
        suggestion: refusal.suggestion,
      });
      continue;
    }
    const [issue] = refusedValueError({ sourcePath: source.file, layer: source.layer }, path, refusal).issues;
    if (issue) {
      const finding = loadIssueFinding(issue);
      findings.push({ ...finding, rule: finding.rule ?? "landofile.validation", severity: "error" });
    }
  }
  return { issues, assignmentValueFindings };
};

const assignmentSourceKey = (source: ValidationIssueSource | undefined) =>
  source && "file" in source && source.file !== undefined
    ? JSON.stringify([source.file, source.layer, source.path])
    : undefined;

// A tooling fragment can fail assignment validation before it contributes to the assembled document.
export const scopeAssignmentValueFindings = (
  findings: readonly ConfigLintViolation[],
  entries: readonly RecordedLoadFailure[],
): readonly ConfigLintViolation[] => {
  if (findings.length === 0) return findings;
  const effective = new Set<string>();
  for (const entry of entries) {
    if (entry.kind !== "local" || !entry.assignment || entry.error._tag !== "LandofileValidationError")
      continue;
    for (const { source, path } of entry.error.issues) {
      // A generated item's diagnostic appends its generated path to the authored origin.
      if (source === undefined || path.length !== source.path.length) continue;
      const key = assignmentSourceKey(source);
      if (key !== undefined) effective.add(key);
    }
  }
  return findings.map((finding) => {
    const key = assignmentSourceKey(finding.source);
    return key !== undefined && effective.has(key)
      ? { ...finding, scopes: ["fragment", "effective"] }
      : finding;
  });
};
