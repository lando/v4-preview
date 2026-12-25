import { Schema } from "effect";

const message = "The local git comparison could not be read.";
const fallback = "Or pass the event's changed paths with --changed-file instead of --diff.";
const reasons = [
  "git-unavailable",
  "not-a-work-tree",
  "head-unborn",
  "unknown-base",
  "ambiguous-base",
  "new-branch",
  "shallow-history",
  "no-merge-base",
  "incomplete-history",
  "too-many-changes",
  "undecodable-path",
  "timeout",
] as const;
export type GitChangesErrorReason = (typeof reasons)[number];
const remedies: Record<GitChangesErrorReason, string> = {
  "git-unavailable": `Install git and make sure it is on PATH. ${fallback}`,
  "not-a-work-tree": `Run from inside a git work tree you own, or point --root at one. ${fallback}`,
  "head-unborn": `Commit at least once on the checked-out branch before comparing it. ${fallback}`,
  "unknown-base": `Pass --diff a branch, tag, or commit that exists locally; Lando never fetches it, so run git fetch first if it only exists on a remote. ${fallback}`,
  "ambiguous-base":
    "More than one ref matches the previous tip. Pass a full commit ID or qualify the ref with refs/heads/ or refs/tags/.",
  "new-branch":
    "A new branch has no previous tip. Pass its changed paths with --changed-file instead of --diff.",
  "shallow-history": `This clone is shallow, so the comparison may be incomplete. Run git fetch --unshallow. ${fallback}`,
  "no-merge-base": `The base and HEAD share no local history. Fetch the missing history with git fetch --unshallow, or compare against a related base. ${fallback}`,
  "incomplete-history": `Commits or trees the comparison needs are missing locally. Fetch them with git fetch --unshallow. ${fallback}`,
  "too-many-changes":
    "GitHub stops matching path filters after 3,000 changed files, so the outcome depends on an order Lando cannot see. Compare against a closer base, or pass the paths that matter with --changed-file.",
  "undecodable-path": `A changed path is not valid UTF-8, so it cannot be matched against path filters. ${fallback}`,
  timeout: `git took too long to answer. Retry, or check the repository with git status. ${fallback}`,
};

/** A failed `readGitChanges`. It never carries git's own output, which can echo repository content. */
export class GithubActionsGitChangesError extends Schema.TaggedError<GithubActionsGitChangesError>()(
  "GithubActionsGitChangesError",
  {
    message: Schema.Literal(message),
    reason: Schema.Literals(reasons),
    remediation: Schema.String,
  },
) {}
export const gitChangesError = (reason: GitChangesErrorReason): GithubActionsGitChangesError =>
  new GithubActionsGitChangesError({ message, reason, remediation: remedies[reason] });
