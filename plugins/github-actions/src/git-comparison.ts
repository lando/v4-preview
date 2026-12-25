import { Schema, Tuple } from "effect";

// ==== Git comparison: the local-history facts `readGitChanges` reads and `planWorkflows` echoes.
/** GitHub matches path filters against at most this many changed files. */
export const maxChangedFiles = 3000;
export const maxFilteredCommits = 1000;
export const CommitId = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u));
export const isZeroCommit = (id: string) => /^(?:0{40}|0{64})$/u.test(id);
const Bounded = Schema.String.check(Schema.isMaxLength(4096));
/** Repository-relative, `/`-separated paths; a rename lists both its old and new path. */
const changedFiles = Schema.Array(Bounded).check(Schema.isMaxLength(maxChangedFiles));
const pullRequest = {
  base: Schema.Struct({
    /** The base exactly as the caller named it. */
    ref: Bounded,
    commit: CommitId,
    /** Present only when `ref` names exactly one local or remote-tracking branch. */
    branch: Schema.optionalKey(Bounded),
  }),
  mergeBase: CommitId,
  head: CommitId,
};
const pushTips = {
  before: Schema.Struct({ ref: Bounded, commit: CommitId.check(Schema.isPattern(/[1-9a-f]/u)) }),
  head: CommitId,
};
const tagPush = { ...pushTips, pathFilters: Schema.Literal("tag") };
const push = {
  ...pushTips,
  commitCount: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: maxFilteredCommits })),
};
const largePush = {
  ...pushTips,
  commitCount: Schema.Int.check(Schema.isGreaterThan(maxFilteredCommits)),
  pathFilters: Schema.Literal("always-run"),
};
// Only ordinary branch pushes and pull requests have a path listing. Reports
// retain the same comparison variants but never include the individual paths.
const listed = [Schema.Struct(pullRequest), Schema.Struct(push)] as const;
const unlisted = [Schema.Struct(largePush), Schema.Struct(tagPush)] as const;
export const GitComparison = Schema.Union([
  ...Tuple.map(listed, Schema.fieldsAssign({ changedFiles })),
  ...unlisted,
]);
export type GitComparison = typeof GitComparison.Type;
export const ReportedGitComparison = Schema.Union([...listed, ...unlisted]).mapMembers(
  Tuple.map(Schema.fieldsAssign({ source: Schema.Literal("caller-supplied-local-git") })),
);
export type ReportedGitComparison = typeof ReportedGitComparison.Type;
