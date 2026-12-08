import { stat } from "node:fs/promises";
import { mapFailures, mapStreamFailures } from "@lando/sdk/command-result";
import type { ProcessExecError, ProcessTimeoutError } from "@lando/sdk/errors";
import {
  HostEnvironment,
  type ProcessResult,
  ProcessRunner,
  type ProcessSpawnOptions,
} from "@lando/sdk/services";
import { Effect, Schema, Stream } from "effect";
import {
  type GitChangesErrorReason,
  type GithubActionsGitChangesError,
  gitChangesError,
} from "./git-changes-error.ts";
import { CommitId, type GitComparison, maxChangedFiles } from "./git-comparison.ts";

const maxListingBytes = 1024 * 1024;
const timeoutMs = 10_000;
// Reading history must never prompt, page, fetch (including a partial clone's lazy fetch), or lock.
const gitSettings = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_LAZY_FETCH: "1",
  GIT_PAGER: "cat",
};
type Environment = Readonly<Record<string, string>>;
/**
 * Variables that select or redirect the repository, object store, or history git reads. Git hooks
 * export `GIT_DIR` and friends, which would otherwise make git compare another repository than
 * `root`. This follows `git rev-parse --local-env-vars` (what git clears when it switches
 * repositories) plus the discovery variables, but keeps that list's `GIT_CONFIG`,
 * `GIT_CONFIG_PARAMETERS` and `GIT_CONFIG_COUNT`: they configure git (CI images pass
 * `safe.directory` that way) rather than choose the repository.
 */
const repositorySelectors = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
  "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
  "GIT_GRAFT_FILE",
  "GIT_SHALLOW_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE",
  "GIT_PREFIX",
]);
/** The host environment without repository selectors, plus the settings above. */
const gitEnvironment = Effect.fnUntraced(function* () {
  const host = (yield* HostEnvironment) ?? process.env;
  const kept = Object.entries(host).flatMap(([name, value]): [string, string][] =>
    value === undefined || repositorySelectors.has(process.platform === "win32" ? name.toUpperCase() : name)
      ? []
      : [[name, value]],
  );
  return { ...Object.fromEntries(kept), ...gitSettings } satisfies Environment;
});
const globalArgs = ["--no-pager", "--no-optional-locks", "-c", "protocol.allow=never"];

const isCommitId = Schema.is(CommitId);

export interface ReadGitChangesOptions {
  /** A directory inside the work tree to compare. */
  readonly root: string;
  /** The branch, tag, or commit the pull request targets. */
  readonly base: string;
}

const request = (root: string, env: Environment, args: readonly string[]): ProcessSpawnOptions => ({
  cmd: "git",
  args: [...globalArgs, ...args],
  cwd: root,
  env,
  replaceEnv: true,
  capture: true,
  timeoutMs,
});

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
) {
  const resolved = yield* git(["rev-parse", "--verify", "--quiet", `${revision}^{commit}`]);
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
  env: Environment,
  range: { readonly from: string; readonly to: string },
) {
  const runner = yield* ProcessRunner;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let paths = 0;
  let exitCode: number | undefined;
  yield* runner
    .streamWithExit({
      ...request(root, env, [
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
      ]),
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
 * Read what a pull request from HEAD into `base` changes: the committed paths between
 * merge-base(base, HEAD) and HEAD, as GitHub's three-dot comparison sees them. Uncommitted
 * changes are ignored. Git runs argv-only against local history: it never fetches, prompts,
 * or pages, and a shallow or incomplete history fails instead of reporting an empty diff.
 */
export const readGitChanges = Effect.fn("GithubActions.readGitChanges")(function* (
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
  const env = yield* gitEnvironment();
  const git: Git = (args) => runner.run(request(options.root, env, args)).pipe(mapFailures(processFailure));
  const probe = yield* git(["rev-parse", "--is-inside-work-tree", "--is-shallow-repository"]);
  const [inside, shallow] = probe.stdout.split("\n");
  if (probe.exitCode !== 0 || inside !== "true") return yield* gitChangesError("not-a-work-tree");
  if (shallow !== "false") return yield* gitChangesError("shallow-history");
  const head = yield* resolveCommit(git, "HEAD", "head-unborn");
  // A revision never starts with "-"; refusing it keeps the base from parsing as a git option.
  if (options.base.startsWith("-")) return yield* gitChangesError("unknown-base");
  const base = yield* resolveCommit(git, options.base, "unknown-base");
  const branch = yield* branchOf(git, options.base);
  const found = yield* git(["merge-base", base, head]);
  const mergeBase = found.stdout.trimEnd();
  if (found.exitCode === 1) return yield* gitChangesError("no-merge-base");
  if (found.exitCode !== 0 || !isCommitId(mergeBase)) return yield* gitChangesError("incomplete-history");
  const changedFiles = yield* listChanges(options.root, env, { from: mergeBase, to: head });
  return {
    base: { ref: options.base, commit: base, ...(branch === undefined ? {} : { branch }) },
    mergeBase,
    head,
    changedFiles,
  };
});
