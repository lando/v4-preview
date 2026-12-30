import { Effect } from "effect";
import { type Git, type InertGitHost, gitBytes, gitOutput, nulFields, oid, utf8 } from "./inert-git.ts";
import { repositoryError } from "./repository-error.ts";
import { type GitWorktreePin, pinnedGit, requireCommit, resolveCommit } from "./worktree-pin.ts";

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

/** Whether Git can read the commit and every tree and file in it. Fails only when that stays unknown. */
export const completeCommit = Effect.fnUntraced(function* (git: Git, commit: string) {
  if (!oid(commit)) return false;
  // Git words an absent object differently per version and clone type, so any refusal by Git counts as absent.
  const absent = "commit-missing";
  return yield* Effect.gen(function* () {
    const resolve = (type: "commit" | "tree") =>
      gitOutput(git, ["rev-parse", "--verify", `${commit}^{${type}}`], undefined, absent).pipe(
        Effect.map((id) => id.trim()),
      );
    if ((yield* resolve("commit")) !== commit) return false;
    const objects = new Map<string, string>([[yield* resolve("tree"), "tree"]]);
    const paths = yield* gitBytes(git, ["ls-tree", "-rtz", commit], undefined, absent);
    for (const entry of nulFields(paths)) {
      const [, kind, id] = /^[0-7]{6} (tree|blob|commit) ([0-9a-f]+)\t/u.exec(entry) ?? [];
      if (kind === undefined || id === undefined || !oid(id)) return false;
      if (kind !== "commit") objects.set(id, kind);
    }
    const result = yield* gitBytes(
      git,
      ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
      { stdin: `${[...objects.keys()].join("\n")}\n` },
      absent,
    );
    const lines = result.toString("utf8").trimEnd().split("\n");
    return (
      lines.length === objects.size &&
      lines.every((line) => {
        const [id, kind] = line.split(" ");
        return id !== undefined && objects.get(id) === kind;
      })
    );
  }).pipe(
    Effect.catchIf(
      ({ reason }) => reason === absent,
      () => Effect.succeed(false),
    ),
  );
});

export const hasCompleteCommit = (host: InertGitHost, pin: GitWorktreePin, commit: string) =>
  Effect.scoped(Effect.flatMap(pinnedGit(host, pin), ({ refs }) => completeCommit(refs, commit)));

/** Whether a branch, remote branch, tag or fetched workspace keeps the commit, so removing another copy loses nothing. */
export const isCommitPreserved = (host: InertGitHost, pin: GitWorktreePin, commit: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { refs } = yield* pinnedGit(host, pin);
      if (!(yield* completeCommit(refs, commit))) return false;
      const names = yield* gitBytes(refs, [
        "for-each-ref",
        "--format=%(refname)%00%(symref)",
        `--contains=${commit}`,
        "refs/heads",
        "refs/remotes",
        "refs/tags",
        "refs/lando/workspaces",
      ]);
      // A symbolic ref can name a worktree's own ref, which goes when that worktree does.
      return names
        .toString("utf8")
        .split("\n")
        .some((line) => line.endsWith("\0"));
    }),
  );

/** The commits that `HEAD`, a branch, a tag or a stash of the repository names. */
export const namedCommits = Effect.fnUntraced(function* (git: Git, knownHead?: string) {
  const named: { readonly name: string; readonly commit: string }[] = [
    {
      name: "HEAD",
      commit: knownHead ?? (yield* requireCommit(git, "HEAD", "The checkout has no usable HEAD commit.")),
    },
  ];
  const listed = yield* gitBytes(git, [
    "for-each-ref",
    "--format=%(refname)%00%(objecttype) %(objectname)%00%(*objecttype) %(*objectname)",
    "refs/heads",
    "refs/tags",
    "refs/stash",
  ]);
  for (const line of listed.toString("utf8").split("\n")) {
    const [name, ...objects] = line.split("\0");
    if (name === undefined || name === "") continue;
    const direct = objects.find((object) => object.startsWith("commit "))?.slice("commit ".length);
    // A tag can name another tag, or no commit at all.
    const commit = direct ?? (yield* resolveCommit(git, name));
    if (commit === undefined) continue;
    if (name !== "refs/stash") {
      named.push({ name, commit });
      continue;
    }
    // Only the newest stash is a ref. The older ones are its reflog.
    const stashes = (yield* gitOutput(git, ["rev-list", "--walk-reflogs", name, "--"]))
      .split("\n")
      .filter(oid);
    for (const [at, stash] of (stashes.length === 0 ? [commit] : stashes).entries())
      named.push({ name: `stash@{${at}}`, commit: stash });
  }
  return named;
});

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
