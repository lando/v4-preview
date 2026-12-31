import { Schema } from "effect";

export class GitRepositoryError extends Schema.TaggedError<GitRepositoryError>()("GitRepositoryError", {
  reason: Schema.Literals([
    "git-unavailable",
    "not-a-repository",
    "unsupported-layout",
    "git-redirected",
    "commit-missing",
    "base-missing",
    "incomplete-history",
    "too-large",
    "invalid-bundle",
    "unstable",
    "unrepresentable",
    "disk-unsupported",
    "ref-conflict",
    "path-conflict",
    "git-failed",
  ]),
  message: Schema.String,
  remediation: Schema.NonEmptyString,
  paths: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Which of the two repositories of a fetch the error is about. */
  side: Schema.optionalKey(Schema.Literals(["workspace", "project"])),
}) {}

const remedies = {
  "git-unavailable": "Install host Git, make sure it is on PATH, and retry.",
  "not-a-repository": "Choose the root of a Git checkout.",
  "unsupported-layout": "Check the reported Git setting or use a checkout with supported metadata.",
  "git-redirected": "Restore the original checkout and Git metadata, then retry.",
  "commit-missing": "Choose a commit that is present in the repository.",
  "base-missing": "Obtain the missing base commits and objects before retrying.",
  "incomplete-history": "Use a complete clone or fetch the missing history and objects yourself.",
  "too-large": "Reduce the amount of data or raise the applicable byte limit.",
  "invalid-bundle": "Generate and send a new Git bundle.",
  unstable: "Stop all writers to the checkout and retry.",
  unrepresentable: "Preserve the affected changes in Git or separately before retrying.",
  "disk-unsupported": "Use a case-sensitive disk or rename the files or folders that differ only in case.",
  "ref-conflict": "Use another name, or repair or delete the ref that has this one, then retry.",
  "path-conflict": "Choose an unused folder path.",
  "git-failed": "Fix the reported error, including any disk-space or permissions problem, then retry.",
} satisfies Record<GitRepositoryError["reason"], string>;

export const repositoryError = (
  reason: GitRepositoryError["reason"],
  message: string,
  paths?: readonly string[],
) => new GitRepositoryError({ reason, message, remediation: remedies[reason], ...(paths && { paths }) });
