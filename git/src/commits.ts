import { Effect } from "effect";
import { isPartialClone } from "./incomplete-history.ts";
import {
  type Git,
  type InertGitHost,
  gitBytes,
  gitLines,
  gitOutput,
  nulFields,
  oid,
  utf8,
} from "./inert-git.ts";
import { peeledObjects } from "./named-commits.ts";
import { repositoryError } from "./repository-error.ts";
import {
  type GitWorktreePin,
  type PinnedGit,
  pinnedGit,
  requireCommit,
  resolveCommit,
} from "./worktree-pin.ts";

export const resolveGitCommit = Effect.fnUntraced(function* (
  host: InertGitHost,
  pin: GitWorktreePin,
  revision: string,
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const { refs } = yield* pinnedGit(host, pin);
      return yield* requireCommit(refs, revision, "The requested Git revision does not resolve to a commit.");
    }),
  );
});

/** Whether Git can read the commits and every tree and file in them. Fails only when that stays unknown. */
export const completeCommits = Effect.fnUntraced(function* (git: Git, commits: readonly string[]) {
  if (!commits.every(oid)) return false;
  // Git words an absent object differently per version and clone type, so any refusal by Git counts as absent.
  const absent = "commit-missing";
  return yield* Effect.gen(function* () {
    const objects = yield* gitBytes(
      git,
      ["rev-list", "--objects", "--no-object-names", "--no-walk", "--stdin"],
      revisions(commits, []),
      absent,
    );
    const kinds = yield* gitBytes(
      git,
      ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
      { stdin: objects },
      absent,
    );
    const lines = kinds.toString("latin1").split("\n");
    const readable = new Set(lines);
    return (
      !lines.some((line) => line.endsWith(" missing")) &&
      commits.every((commit) => readable.has(`${commit} commit`))
    );
  }).pipe(
    Effect.catchIf(
      ({ reason }) => reason === absent,
      () => Effect.succeed(false),
    ),
  );
});

export const completeCommit = (git: Git, commit: string) => completeCommits(git, [commit]);

export const hasCompleteCommit = (host: InertGitHost, pin: GitWorktreePin, commit: string) =>
  Effect.scoped(Effect.flatMap(pinnedGit(host, pin), ({ refs }) => completeCommit(refs, commit)));

/**
 * Prepare the proof that `git fetch` makes before it moves a ref: everything from the commits down to what the
 * repository's refs reach now is there. It can run again after the refs moved.
 */
export const historyProof = Effect.fnUntraced(function* (repo: PinnedGit, commits: readonly string[]) {
  const reached: string[] = [];
  yield* gitLines(repo.refs, ["for-each-ref", "--format=%(objectname)"], {}, (id) => reached.push(id));
  const promised = isPartialClone(repo) ? ["--exclude-promisor-objects"] : [];
  const absent = "commit-missing";
  return gitOutput(
    repo.refs,
    ["rev-list", "--objects", "--quiet", ...promised, "--stdin"],
    revisions(commits, reached),
    absent,
  ).pipe(
    Effect.as(true),
    Effect.catchIf(
      ({ reason }) => reason === absent,
      () => Effect.succeed(false),
    ),
  );
});

export const revisions = (include: Iterable<string>, exclude: Iterable<string>) => ({
  stdin: [...[...include].map((id) => `${id}\n`), ...[...exclude].map((id) => `^${id}\n`)].join(""),
});

export const presentCommits = Effect.fnUntraced(function* (git: Git, commits: Iterable<string>) {
  const present = new Set<string>();
  for (const [id, object] of yield* peeledObjects(git, commits))
    if (object.kind === "found" && object.type === "commit" && object.id === id) present.add(id);
  return present;
});

/**
 * The commits that no other one of them contains, given commits whose history is of no interest. Where history
 * is missing or unreadable, a commit that another one contains can stay in the answer.
 */
export const independentCommits = Effect.fnUntraced(function* (
  git: Git,
  commits: ReadonlySet<string>,
  exclude: Iterable<string>,
) {
  const tips = new Set(commits);
  if (tips.size > 1)
    yield* gitLines(
      git,
      ["rev-list", "--parents", "--ignore-missing", "--missing=allow-any", "--stdin"],
      revisions(commits, exclude),
      (line) => {
        for (const parent of line.split(" ").slice(1)) tips.delete(parent);
      },
    ).pipe(
      Effect.catchIf(
        ({ reason }) => reason === "git-failed",
        () => Effect.void,
      ),
    );
  return tips;
});

const preservingRefs = ["refs/heads", "refs/remotes", "refs/tags", "refs/lando/workspaces"] as const;
const commitRef = /^refs\/lando\/workspaces\/.+\.(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

/**
 * The commits that no branch, remote branch, tag or workspace ref keeps, found with a fixed number of Git
 * processes. A ref for another workspace's `HEAD` keeps nothing, because Lando moves it; `ref` is the one of
 * this workspace. In a partial clone a kept commit can lack files, which its promisor remote still has.
 */
export const unpreservedCommits = (
  host: InertGitHost,
  pin: GitWorktreePin,
  { commits, ref }: { readonly commits: Iterable<string>; readonly ref: string },
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { refs } = yield* pinnedGit(host, pin);
      const wanted = new Set(commits);
      if (wanted.size === 0) return wanted;
      const present = yield* presentCommits(refs, wanted);
      const keepers: string[] = [];
      // A symbolic ref can name a worktree's own ref, which goes when that worktree does.
      yield* gitLines(
        refs,
        ["for-each-ref", "--format=%(objectname)%00%(refname)%00%(symref)", ...preservingRefs],
        {},
        (line) => {
          const [id = "", name = "", symbolic] = line.split("\0");
          const keeps = !name.startsWith("refs/lando/") || name === ref || commitRef.test(name);
          if (symbolic === "" && keeps) keepers.push(id);
        },
      );
      const kept = new Set(present);
      if (kept.size > 0)
        yield* gitLines(
          refs,
          // A commit left over from pruned history is present without its parents.
          ["rev-list", "--ignore-missing", "--missing=allow-any", "--stdin"],
          revisions(present, keepers),
          (commit) => kept.delete(commit),
        );
      return new Set([...wanted].filter((commit) => !kept.has(commit)));
    }),
  );

export const treeContainsPath = Effect.fnUntraced(function* (git: Git, commit: string, path: string) {
  if (!oid(commit)) return yield* repositoryError("commit-missing", "A full Git commit ID is required.");
  const files = yield* gitBytes(git, ["ls-tree", "-rtz", commit]);
  const folded = path.toLowerCase();
  return nulFields(files).some((entry) => {
    const tab = entry.indexOf("\t");
    if (tab === -1) return false;
    const name = utf8(entry.slice(tab + 1)).toLowerCase();
    const mode = entry.slice(0, 6);
    return name === folded || ((mode === "120000" || mode === "160000") && folded.startsWith(`${name}/`));
  });
});

export const commitContainsPath = (host: InertGitHost, pin: GitWorktreePin, commit: string, path: string) =>
  Effect.scoped(Effect.flatMap(pinnedGit(host, pin), ({ refs }) => treeContainsPath(refs, commit, path)));

export const recentCommits = (
  host: InertGitHost,
  pin: GitWorktreePin,
  options: { readonly include: readonly string[]; readonly limit: number },
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { refs } = yield* pinnedGit(host, pin);
      if (
        !Number.isSafeInteger(options.limit) ||
        options.limit < 0 ||
        options.limit > 64 ||
        options.include.length > 64
      )
        return yield* repositoryError("too-large", "At most 64 recent Git commits can be requested.");
      if (options.limit === 0) return [];
      const include = new Set<string>();
      for (const revision of options.include) {
        const commit = yield* resolveCommit(refs, revision);
        if (commit !== undefined) include.add(commit);
        if (include.size === options.limit) return [...include];
      }
      const result = yield* gitOutput(refs, ["rev-list", `--max-count=${options.limit}`, "--all", "--"]);
      return [...new Set([...include, ...result.split("\n").filter(oid)])].slice(0, options.limit);
    }),
  );
