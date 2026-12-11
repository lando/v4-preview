import { Schema } from "effect";

// ==== Git comparison: the local-history facts `readGitChanges` reads and `planWorkflows` echoes.
/** GitHub matches path filters against at most this many changed files. */
export const maxChangedFiles = 3000;
export const CommitId = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u));
const Bounded = Schema.String.check(Schema.isMaxLength(4096));
const endpoints = {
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
/** Committed changes of a pull request from HEAD into `base`, read from local history only. */
export const GitComparison = Schema.Struct({
  ...endpoints,
  /** Repository-relative, `/`-separated paths; a rename lists both its old and new path. */
  changedFiles: Schema.Array(Bounded).check(Schema.isMaxLength(maxChangedFiles)),
});
export type GitComparison = typeof GitComparison.Type;
/** The comparison a plan was given, echoed as the caller's local git facts, never verified evidence. */
export const ReportedGitComparison = Schema.Struct({
  source: Schema.Literal("caller-supplied-local-git"),
  ...endpoints,
});
export type ReportedGitComparison = typeof ReportedGitComparison.Type;
