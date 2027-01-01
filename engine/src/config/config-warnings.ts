import { type LandoCommandWarning, type ValidationIssue, formatValidationIssuePath } from "@lando/sdk/schema";

/** The warning that a config file still holds issues the edit left in place. */
export const preexistingConfigIssuesWarning = (
  file: string,
  issues: readonly ValidationIssue[],
  indexedSelectors = false,
): LandoCommandWarning => {
  const issueFile = ({ source }: ValidationIssue) =>
    source && "file" in source ? (source.file ?? file) : file;
  const otherFile = issues.some((issue) => issueFile(issue) !== file);
  return {
    code: "LANDO_CONFIG_PREEXISTING_ISSUES",
    message: otherFile
      ? "Pre-existing issues remain in the configuration."
      : `Pre-existing issues remain in ${file}.`,
    issues: issues.map((original) => {
      // Authored selectors and advice can carry an identity taken from the new value.
      const { displayPath: _displayPath, suggestion: _suggestion, ...indexed } = original;
      const issue: ValidationIssue = indexedSelectors ? indexed : original;
      if (issue.suggestion !== undefined) return issue;
      const target = issueFile(issue);
      if (target !== file) {
        const path = issue.displayPath ?? formatValidationIssuePath(issue.source?.path ?? issue.path);
        return { ...issue, suggestion: path ? `Edit ${target} to fix ${path}.` : `Edit ${target}.` };
      }
      const path =
        issue.displayPath ??
        formatValidationIssuePath(indexedSelectors ? (issue.source?.path ?? issue.path) : issue.path);
      return { ...issue, suggestion: `Fix or unset ${path} in ${file}.` };
    }),
    remediation: otherFile
      ? "Fix the remaining issues in the files shown above."
      : `Fix the remaining issues in ${file} with set/unset, or edit the file.`,
  };
};
