import { join } from "node:path";
import { Effect, type Scope } from "effect";
import { namedCommits } from "./commits.ts";
import { openWorktreeView } from "./git-view.ts";
import { type InertGitHost, displayGitPath, gitFs, gitOutput, nulBytes, optionalStat } from "./inert-git.ts";
import { type GitRepositoryError, repositoryError } from "./repository-error.ts";
import { type GitlinkChange, readSubmodule, readSubmoduleMetadata } from "./submodules.ts";
import { copyWorktreeIndex, readStagedPaths, rebuildIndex } from "./worktree-index.ts";
import {
  type IgnoreReceipt,
  pathIdentity,
  readManagedReceipt,
  readTrackedRepositories,
  readWorktreePath,
} from "./worktree-paths.ts";
import {
  type GitWorktreePin,
  type PinnedGit,
  pinnedGit,
  recheckGitWorktreePin,
  requireCommit,
  resolveCommit,
} from "./worktree-pin.ts";
import { readFilteredChanges, readStatus } from "./worktree-status.ts";

type Submodule = { readonly path: string; readonly state: "unpopulated" | "clean" | "changed" };
type WorktreeState = {
  readonly headCommit: string;
  readonly changed: readonly string[];
  readonly untracked: readonly string[];
  readonly ignored: readonly string[];
  readonly nestedRepositories: readonly string[];
  /** The nested repositories no other list covers, because Git tracks files in their folder. */
  readonly hiddenRepositories: readonly string[];
  readonly submodules: readonly Submodule[];
  readonly submoduleMetadata: readonly string[];
  readonly links: readonly GitlinkChange[];
  readonly preservedFilters: ReadonlySet<string>;
  readonly blockedFilters: readonly string[];
  readonly index: Effect.Success<ReturnType<typeof copyWorktreeIndex>>;
  readonly view: Effect.Success<ReturnType<typeof openWorktreeView>>;
  readonly identity: string;
};

export const snapshotWorktree = Effect.fnUntraced(function* (
  host: InertGitHost,
  repo: PinnedGit,
  options: {
    readonly unchanged: readonly IgnoreReceipt[];
    readonly prefix?: string;
  },
): Effect.fn.Return<WorktreeState, GitRepositoryError, Scope.Scope> {
  const { pin, refs } = repo;
  const head = yield* requireCommit(refs, "HEAD", "The checkout has no usable HEAD commit.");
  const view = yield* openWorktreeView(host, repo, { head });
  const index = yield* copyWorktreeIndex(repo, view);
  const statusOptions = { root: pin.root, ignoreCase: view.ignoreCase, entries: index.entries };
  const status = yield* readStatus(view.git, statusOptions);
  // Ignoring submodules also hides staged gitlink changes. Read those separately without inspecting their worktrees.
  const stagedChanges = yield* readStagedPaths(view.git, head);
  const filters = yield* readFilteredChanges(repo, view.git, {
    entries: index.entries,
    changed: new Set([...status.changed, ...stagedChanges]),
  });
  const changed = new Set([
    ...status.changed.filter((path) => !filters.preserved.has(path)),
    ...stagedChanges,
  ]);
  const blockedFilters = [...filters.blocked];
  const untracked = new Set(status.untracked);
  const ignored = new Set(status.ignored);
  const displaced: string[] = [];
  for (const entry of index.entries) {
    if (
      entry.stage === "0" &&
      entry.mode !== "160000" &&
      changed.has(entry.path) &&
      (yield* readWorktreePath(pin.root, entry.path))?.isDirectory() === true
    )
      displaced.push(entry.path);
  }
  if (displaced.length !== 0) {
    // A tracked file masks the contents of a directory that replaced it.
    const exposed = view.index("displaced-index");
    yield* rebuildIndex(view.git, exposed, pin.root);
    yield* gitOutput(exposed, ["update-index", "--force-remove", "-z", "--stdin"], {
      stdin: nulBytes(displaced),
    });
    const replaced = new Set(displaced);
    const listing = yield* readStatus(exposed, {
      ...statusOptions,
      entries: index.entries.filter(({ path }) => !replaced.has(path)),
    });
    const insideReplacement = (path: string) => {
      const components = path.split("/");
      return components.some((_, at) => replaced.has(components.slice(0, at + 1).join("/")));
    };
    for (const path of listing.untracked.filter(insideReplacement)) untracked.add(path);
    for (const path of listing.ignored.filter(insideReplacement)) ignored.add(path);
  }
  const submodules: Submodule[] = [];
  const submoduleRepositories: string[] = [];
  const links: GitlinkChange[] = [];
  const sparseOmissions = new Set(index.skip);
  const digest = new Bun.CryptoHasher("sha256");
  const prefix = options.prefix ?? "";
  const metadata = yield* readSubmoduleMetadata(pin.gitDir);
  const submoduleMetadata = metadata.map((name) => `${prefix}${name.toString("latin1")}`).sort();
  for (const entry of index.entries) {
    if (entry.mode !== "160000" || entry.stage !== "0") continue;
    const sub = yield* readSubmodule(host, repo, entry);
    const path = `${prefix}${entry.path}`;
    switch (sub.kind) {
      case "missing":
        if (sparseOmissions.has(entry.path)) submodules.push({ path, state: "unpopulated" });
        else {
          changed.add(entry.path);
          submodules.push({ path, state: "changed" });
          links.push({ kind: "remove", path: entry.path });
        }
        break;
      case "empty":
        submodules.push({ path, state: "unpopulated" });
        for (const file of sub.files) untracked.add(file);
        break;
      case "populated": {
        const nested = yield* Effect.scoped(
          snapshotWorktree(host, sub.repo, {
            unchanged: [],
            prefix: `${path}/`,
          }),
        );
        const dirty =
          nested.changed.length !== 0 ||
          nested.untracked.length !== 0 ||
          nested.ignored.length !== 0 ||
          nested.nestedRepositories.length !== 0;
        const moved = nested.headCommit !== entry.oid;
        if (dirty || moved) changed.add(entry.path);
        for (const file of nested.untracked) untracked.add(`${entry.path}/${file}`);
        for (const file of nested.ignored) ignored.add(`${entry.path}/${file}`);
        for (const file of nested.blockedFilters) blockedFilters.push(`${entry.path}/${file}`);
        submodules.push({ path, state: dirty || moved ? "changed" : "clean" }, ...nested.submodules);
        submoduleMetadata.push(...nested.submoduleMetadata);
        for (const folder of nested.nestedRepositories) submoduleRepositories.push(`${entry.path}/${folder}`);
        links.push({ kind: "write", path: entry.path, commit: nested.headCommit, dirty });
        digest.update(JSON.stringify([nested.identity, sub.repo.pin]));
        break;
      }
      default:
        return sub satisfies never;
    }
  }
  const tracked = new Set(index.entries.map(({ path }) => path));
  for (const receipt of options.unchanged) {
    const state = yield* readManagedReceipt(pin.root, receipt, tracked);
    if (state === undefined) continue;
    const { path, matches } = state;
    untracked.delete(path);
    ignored.delete(path);
    if (!matches) untracked.add(path);
  }
  const hiddenRepositories = yield* readTrackedRepositories(pin.root, tracked);
  digest
    .update(head)
    .update(index.raw)
    .update(JSON.stringify([status.fields, submodules, submoduleMetadata, hiddenRepositories]));
  const omittedRepositories = yield* pathIdentity(
    pin.root,
    {
      changed,
      omitted: new Set([...untracked, ...ignored]),
      populatedSubmodules: new Set(links.filter(({ kind }) => kind === "write").map(({ path }) => path)),
    },
    digest,
  );
  if ((yield* resolveCommit(refs, "HEAD")) !== head)
    return yield* repositoryError("unstable", "HEAD changed during the checkout inspection.");
  return {
    headCommit: head,
    changed: [...changed].sort(),
    untracked: [...untracked].sort(),
    ignored: [...ignored].sort(),
    nestedRepositories: [
      ...new Set([...hiddenRepositories, ...omittedRepositories, ...submoduleRepositories]),
    ].sort(),
    hiddenRepositories,
    submodules,
    submoduleMetadata: [...new Set(submoduleMetadata)].sort(),
    links,
    preservedFilters: filters.preserved,
    blockedFilters,
    index,
    view,
    identity: digest.digest("hex"),
  };
});

/** What Git would `--continue` or `--abort`. A clean checkout can still be in the middle of one. */
const unfinishedOperation = Effect.fnUntraced(function* ({ pin, refs }: PinnedGit) {
  const exists = (name: string) =>
    gitFs(() => optionalStat(join(pin.gitDir, name)), "Could not inspect the checkout's Git state.").pipe(
      Effect.map((info) => info !== undefined),
    );
  // Git can keep these as refs instead of files.
  const named = (name: string) =>
    resolveCommit(refs, name).pipe(Effect.map((commit) => commit !== undefined));
  // A stopped rebase also names the commit it picked, so look for the rebase first.
  if ((yield* exists("rebase-merge")) || (yield* exists("rebase-apply"))) return "rebase";
  if (yield* named("MERGE_HEAD")) return "merge";
  if (yield* named("REVERT_HEAD")) return "revert";
  if ((yield* named("CHERRY_PICK_HEAD")) || (yield* exists("sequencer"))) return "cherry-pick";
  if (yield* exists("BISECT_LOG")) return "bisect";
  return undefined;
});

/** Everything that deleting the checkout would lose. `identity` changes when any of it does. */
export const inspectGitWorktree = (
  host: InertGitHost,
  pin: GitWorktreePin,
  options: { readonly unchanged?: readonly IgnoreReceipt[] } = {},
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const repo = yield* pinnedGit(host, pin);
      const snapshot = yield* snapshotWorktree(host, repo, { unchanged: options.unchanged ?? [] });
      const operation = yield* unfinishedOperation(repo);
      const commits = yield* namedCommits(repo.refs);
      yield* recheckGitWorktreePin(pin);
      return {
        headCommit: snapshot.headCommit,
        commits,
        ...(operation === undefined ? {} : { operation }),
        changed: snapshot.changed.map(displayGitPath),
        untracked: snapshot.untracked.map(displayGitPath),
        ignored: snapshot.ignored.map(displayGitPath),
        nestedRepositories: snapshot.nestedRepositories.map(displayGitPath),
        submodules: snapshot.submodules.map(({ path, state }) => ({ path: displayGitPath(path), state })),
        submoduleMetadata: snapshot.submoduleMetadata.map(displayGitPath),
        identity: new Bun.CryptoHasher("sha256")
          .update(JSON.stringify([snapshot.identity, operation, commits]))
          .digest("hex"),
      };
    }),
  );
