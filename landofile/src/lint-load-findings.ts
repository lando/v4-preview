import { ConfigLintRule, type ConfigLintViolation, type ValidationIssue } from "@lando/sdk/schema";
import type { DeferredLoadRefusal } from "./load-failures.ts";

type LoadFinding = ValidationIssue & Partial<Pick<ConfigLintViolation, "rule" | "reason">>;

/** A recorded load failure's issue as lint reports it: its rule becomes the `landofile.load` reason. */
export const loadIssueFinding = (issue: ValidationIssue): LoadFinding =>
  issue.rule !== undefined && issue.rule !== ConfigLintRule.LandofileValidation
    ? { ...issue, rule: ConfigLintRule.LandofileLoad, reason: issue.rule }
    : issue;

/** A deferred refusal as lint reports it, at its authored source. */
export const deferredRefusalFinding = ({ error, source }: DeferredLoadRefusal): LoadFinding => ({
  rule: ConfigLintRule.LandofileLoad,
  reason: error._tag,
  path: source.path,
  source,
  message: error.message,
  suggestion: error.remediation,
});
