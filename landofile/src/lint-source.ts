import {
  ConfigLintRule,
  type ConfigLintRuleId,
  type ConfigLintViolation,
  type ValidationIssue,
} from "@lando/sdk/schema";
import { type LandofileProvenance, type SourceDocument, provenanceOf } from "./provenance.ts";
import { issueCoordinates } from "./source-coordinates.ts";
import { getLandofileValueSource } from "./validation.ts";

export const attributeEffectiveLintIssue = (
  value: object,
  issue: ValidationIssue & { readonly rule: ConfigLintRuleId; readonly severity?: "error" | "warning" },
  provenance: LandofileProvenance | undefined = provenanceOf(value),
): ConfigLintViolation => {
  const source =
    issue.source ??
    (issue.path[0] === "pluginEndpoints" ? undefined : getLandofileValueSource(provenance, issue.path));
  return attributeLintIssue(
    { ...issue, severity: issue.severity ?? "error", ...(source === undefined ? {} : { source }) },
    "effective",
    provenance?.documents ?? [],
  );
};

// A finding is classified by rule and severity. The decoder kind is not part of that contract, and
// scopes decode different inputs, so keeping it would split one defect into per-scope findings.
export const attributeLintIssue = (
  {
    kind: _kind,
    coordinateTarget,
    ...issue
  }: ValidationIssue &
    Partial<Pick<ConfigLintViolation, "rule" | "reason" | "severity">> & {
      readonly coordinateTarget?: "value";
    },
  scope: "fragment" | "effective",
  documents: readonly SourceDocument[],
): ConfigLintViolation => ({
  ...issue,
  rule: issue.rule ?? ConfigLintRule.LandofileValidation,
  severity: issue.severity ?? "error",
  scopes: [scope],
  ...issueCoordinates(issue.source, documents, coordinateTarget),
});
