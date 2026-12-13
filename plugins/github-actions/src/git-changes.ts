import { stat } from "node:fs/promises";
import { gitRepositoryRequest } from "@lando/git/repository-request";
import { mapFailures, mapStreamFailures } from "@lando/sdk/command-result";
import type { ProcessExecError, ProcessTimeoutError } from "@lando/sdk/errors";
import { type ProcessResult, ProcessRunner } from "@lando/sdk/services";
import { Effect, Schema, Stream } from "effect";
import {
  type GitChangesErrorReason,
  type GithubActionsGitChangesError,
  gitChangesError,
} from "./git-changes-error.ts";
import {
  CommitId,
  type GitComparison,
  isZeroCommit,
  maxChangedFiles,
  maxFilteredCommits,
} from "./git-comparison.ts";

const maxListingBytes = 1024 * 1024;
const timeoutMs = 10_000;
const isCommitId = Schema.is(CommitId);

export interface ReadGitChangesOptions {
  /** A directory inside the work tree to compare. */
  readonly root: string;
  /** The pull request target or the explicit pre-push tip. */
  readonly base: string;
  readonly event?: "pull_request" | "push";
  /** The pushed ref identifies tags, which never consult path filters. */
  readonly ref?: string;
}

const processFailure = (error: ProcessExecError | ProcessTimeoutError): GithubActionsGitChangesError => {
  switch (error._tag) {
    case "ProcessExecError":
      return gitChangesError("git-unavailable");
    case "ProcessTimeoutError":
      return gitChangesError("timeout");
    default:
      return error satisfies never;
  }
};

type Git = (args: readonly string[]) => Effect.Effect<ProcessResult, GithubActionsGitChangesError>;

const resolveCommit = Effect.fnUntraced(function* (
  git: Git,
  revision: string,
  reason: GitChangesErrorReason,
  rejectAmbiguity = false,
) {
  // Git can resolve a short name to a tag and still exit zero when a branch
  // shares its name. --quiet suppresses that warning, even with a suffix like ~1.
  const resolved = yield* git([
    ...(rejectAmbiguity ? ["-c", "core.warnAmbiguousRefs=true"] : []),
    "rev-parse",
    "--verify",
    rejectAmbiguity ? "--end-of-options" : "--quiet",
    `${revision}^{commit}`,
  ]);
  if (rejectAmbiguity && /^warning: refname '.*' is ambiguous\.\r?$/mu.test(Bun.stripANSI(resolved.stderr)))
    return yield* gitChangesError("ambiguous-base");
  const id = resolved.stdout.trimEnd();
  if (resolved.exitCode !== 0 || !isCommitId(id)) return yield* gitChangesError(reason);
  return id;
});

/** `refs/heads/x` and `refs/remotes/<remote>/x` name branch `x`; an ambiguous name resolves to no ref. */
const branchOf = Effect.fnUntraced(function* (git: Git, base: string) {
  const symbolic = yield* git(["rev-parse", "--verify", "--quiet", "--symbolic-full-name", base]);
  const name = symbolic.exitCode === 0 ? symbolic.stdout.trimEnd() : "";
  if (name.startsWith("refs/heads/")) return name.slice("refs/heads/".length);
  if (!name.startsWith("refs/remotes/")) return undefined;
  const tracking = name.slice("refs/remotes/".length);
  const remotes = yield* git(["remote"]);
  if (remotes.exitCode !== 0) return undefined;
  const [remote, ...others] = remotes.stdout
    .split("\n")
    .filter((candidate) => candidate !== "" && tracking.startsWith(`${candidate}/`));
  if (remote === undefined || others.length > 0) return undefined;
  const branch = tracking.slice(remote.length + 1);
  return branch === "HEAD" ? undefined : branch;
});

const listChanges = Effect.fnUntraced(function* (
  root: string,
  range: { readonly from: string; readonly to: string },
) {
  const runner = yield* ProcessRunner;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let paths = 0;
  let exitCode: number | undefined;
  yield* runner
    .streamWithExit({
      ...gitRepositoryRequest(
        root,
        [
          "diff-tree",
          "-r",
          "-z",
          "--name-only",
          "--no-renames",
          "--no-ext-diff",
          "--no-textconv",
          "--ignore-submodules=none",
          range.from,
          range.to,
        ],
        { timeoutMs },
      ),
      // The listing enforces its own byte and path budget instead of the runner's capture limit.
      capture: false,
    })
    .pipe(
      mapStreamFailures(processFailure),
      Stream.runForEach((event) => {
        if ("exitCode" in event) {
          exitCode = event.exitCode;
          return Effect.void;
        }
        switch (event.kind) {
          case "stdout":
            chunks.push(event.chunk);
            bytes += event.chunk.byteLength;
            paths += event.chunk.reduce((count, byte) => (byte === 0 ? count + 1 : count), 0);
            return paths > maxChangedFiles || bytes > maxListingBytes
              ? Effect.fail(gitChangesError("too-many-changes"))
              : Effect.void;
          case "stderr":
            return Effect.void;
          default:
            return event.kind satisfies never;
        }
      }),
    );
  if (exitCode !== 0) return yield* gitChangesError("incomplete-history");
  const output = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(output),
    catch: () => gitChangesError("undecodable-path"),
  });
  return text.split("\0").filter((path) => path !== "");
});

/**
 * Compare HEAD to the supplied pre-push tip or (by default) the pull request's merge base.
 * Uncommitted changes are ignored. Git runs argv-only against local history: it never fetches, prompts,
 * or pages, and a shallow or incomplete history fails instead of reporting an empty diff.
 */
const compare = Effect.fn("GithubActions.readGitChanges")(function* (
  options: ReadGitChangesOptions,
): Effect.fn.Return<GitComparison, GithubActionsGitChangesError, ProcessRunner> {
  const runner = yield* ProcessRunner;
  // A spawn into a missing cwd fails like a missing git binary; tell them apart first.
  const isDirectory = yield* Effect.promise(() =>
    stat(options.root).then(
      (entry) => entry.isDirectory(),
      () => false,
    ),
  );
  if (!isDirectory) return yield* gitChangesError("not-a-work-tree");
  const push = options.event === "push";
  const git: Git = (args) => {
    const request = gitRepositoryRequest(options.root, args, { timeoutMs });
    return runner
      .run(push ? { ...request, env: { ...request.env, LC_ALL: "C" } } : request)
      .pipe(mapFailures(processFailure));
  };
  const probe = yield* git(["rev-parse", "--is-inside-work-tree", "--is-shallow-repository"]);
  const [inside, shallow] = probe.stdout.split("\n");
  if (probe.exitCode !== 0 || inside !== "true") return yield* gitChangesError("not-a-work-tree");
  if (shallow !== "false") return yield* gitChangesError("shallow-history");
  const head = yield* resolveCommit(git, "HEAD", "head-unborn");
  // A revision never starts with "-"; refusing it keeps the base from parsing as a git option.
  if (!options.base || options.base.startsWith("-")) return yield* gitChangesError("unknown-base");
  if (push && isZeroCommit(options.base)) return yield* gitChangesError("new-branch");
  const base = yield* resolveCommit(git, options.base, "unknown-base", push);
  if (push) {
    const before = { ref: options.base, commit: base };
    if (options.ref?.startsWith("refs/tags/")) return { before, head, pathFilters: "tag" };
    // The old tip may have been discarded by a force push. Count only commits
    // introduced by HEAD, but compare both trees, including paths lost with the old tip.
    const count = yield* git(["rev-list", "--count", `${base}..${head}`, "--"]);
    const text = count.stdout.trim();
    const commitCount = Number(text);
    if (count.exitCode !== 0 || !/^\d+$/u.test(text) || !Number.isSafeInteger(commitCount))
      return yield* gitChangesError("incomplete-history");
    if (commitCount > maxFilteredCommits) return { before, head, commitCount, pathFilters: "always-run" };
    const changedFiles = yield* listChanges(options.root, { from: base, to: head });
    return { before, head, commitCount, changedFiles };
  }
  const branch = yield* branchOf(git, options.base);
  const found = yield* git(["merge-base", base, head]);
  const mergeBase = found.stdout.trimEnd();
  if (found.exitCode === 1) return yield* gitChangesError("no-merge-base");
  if (found.exitCode !== 0 || !isCommitId(mergeBase)) return yield* gitChangesError("incomplete-history");
  const changedFiles = yield* listChanges(options.root, { from: mergeBase, to: head });
  return {
    base: { ref: options.base, commit: base, ...(branch === undefined ? {} : { branch }) },
    mergeBase,
    head,
    changedFiles,
  };
});

type ComparisonResult<A extends GitComparison> = Effect.Effect<
  A,
  GithubActionsGitChangesError,
  ProcessRunner
>;

/** Omitting the event retains the pull request comparison and its merge base. */
export function readGitChanges(
  options: ReadGitChangesOptions & { readonly event?: "pull_request" },
): ComparisonResult<Extract<GitComparison, { mergeBase: string }>>;
export function readGitChanges(
  options: ReadGitChangesOptions & { readonly event: "push" },
): ComparisonResult<Extract<GitComparison, { before: unknown }>>;
export function readGitChanges(options: ReadGitChangesOptions): ComparisonResult<GitComparison>;
export function readGitChanges(options: ReadGitChangesOptions) {
  return compare(options);
}
