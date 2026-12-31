import { readdir, rm } from "node:fs/promises";
import { Effect } from "effect";
import { completeCommit } from "./commits.ts";
import { openWorktreeView } from "./git-view.ts";
import {
  type Git,
  type InertGitHost,
  displayGitPath,
  gitExitError,
  gitFs,
  gitOutput,
  nulBytes,
  oid,
  pathBytes,
  stagePath,
  writeGitPayload,
} from "./inert-git.ts";
import { repositoryError } from "./repository-error.ts";
import type { GitlinkChange } from "./submodules.ts";
import { copyWorktreeIndex, readStagedPaths, treeValues } from "./worktree-index.ts";
import { snapshotWorktree } from "./worktree-inspection.ts";
import { readWorktreePath } from "./worktree-paths.ts";
import {
  type GitWorktreePin,
  type PinnedGit,
  pinnedGit,
  recheckGitWorktreePin,
  requireCommit,
} from "./worktree-pin.ts";
import { readTrackedChanges } from "./worktree-status.ts";

export const freezeWorktree = Effect.fnUntraced(function* (
  git: Git,
  links: readonly GitlinkChange[],
  filters?: { readonly preserved: ReadonlySet<string>; readonly changed: readonly string[] },
) {
  const update: string[] = [];
  const remove: string[] = [];
  const checked = filters === undefined ? undefined : new Set(filters.changed);
  for (const { path, kind } of yield* readTrackedChanges(git)) {
    // The rebuilt index has no stat cache; raw diff can also list content that status proved unchanged.
    if (checked !== undefined && (!checked.has(path) || filters?.preserved.has(path) === true)) continue;
    if (kind === "D") remove.push(path);
    else if (kind === "M" || kind === "T") update.push(path);
    else
      return yield* repositoryError(
        "unrepresentable",
        "The checkout contains an unsupported tracked change.",
      );
  }
  const dirty: string[] = [];
  const gitlinks: string[] = [];
  for (const link of links) {
    switch (link.kind) {
      case "remove":
        remove.push(link.path);
        break;
      case "write":
        if (link.dirty) dirty.push(displayGitPath(link.path));
        else gitlinks.push(`160000 ${link.commit}\t${link.path}`);
        break;
      default:
        return link satisfies never;
    }
  }
  if (dirty.length !== 0)
    return yield* repositoryError("unrepresentable", "A submodule has edits or extra files.", dirty);
  if (remove.length !== 0)
    yield* gitOutput(git, ["update-index", "--force-remove", "-z", "--stdin"], { stdin: nulBytes(remove) });
  if (update.length !== 0)
    yield* gitOutput(git, ["update-index", "--add", "-z", "--stdin"], { stdin: nulBytes(update) });
  if (gitlinks.length !== 0)
    yield* gitOutput(git, ["update-index", "-z", "--index-info"], {
      stdin: nulBytes(gitlinks),
    });
  const tree = (yield* gitOutput(git, ["write-tree"])).trim();
  if (!oid(tree))
    return yield* repositoryError("git-failed", "Git did not return the frozen checkout's tree ID.");
  return tree;
});

const freeze = Effect.fnUntraced(function* (
  host: InertGitHost,
  repo: PinnedGit,
  options: Parameters<typeof snapshotWorktree>[2],
) {
  const snapshot = yield* snapshotWorktree(host, repo, options);
  const { index, view, headCommit } = snapshot;
  const conflicts = index.entries
    .filter(({ stage }) => stage !== "0")
    .map(({ path }) => displayGitPath(path));
  if (conflicts.length !== 0)
    return yield* repositoryError(
      "unrepresentable",
      "Resolve the conflicted Git index entries before exporting.",
      [...new Set(conflicts)],
    );
  const changed = new Set(snapshot.changed);
  const replacements: string[] = [];
  for (const { mode, path } of index.entries) {
    if (
      mode !== "160000" &&
      changed.has(path) &&
      (yield* readWorktreePath(repo.pin.root, `${path}/.git`)) !== undefined
    )
      replacements.push(displayGitPath(path));
  }
  if (replacements.length !== 0)
    return yield* repositoryError(
      "unrepresentable",
      "A Git repository replaced a tracked file. Move the nested repository or commit the replacement with Git before exporting.",
      replacements,
    );
  if (snapshot.blockedFilters.length !== 0)
    return yield* repositoryError(
      "unrepresentable",
      "An external Git filter controls these files. Commit them with Git instead.",
      snapshot.blockedFilters.map(({ path }) => displayGitPath(path)),
    );
  const uninitialized = snapshot.submodules.filter(
    (module) =>
      module.state === "unpopulated" && snapshot.untracked.some((path) => path.startsWith(`${module.path}/`)),
  );
  if (uninitialized.length !== 0)
    return yield* repositoryError(
      "unrepresentable",
      "An uninitialized submodule contains extra files.",
      uninitialized.map(({ path }) => displayGitPath(path)),
    );
  const tree = yield* freezeWorktree(view.git, snapshot.links, {
    preserved: snapshot.preservedFilters,
    changed: snapshot.changed,
  });
  const stagedPaths = yield* readStagedPaths(index.original, headCommit, { hideIntentToAdd: true });
  if (stagedPaths.length !== 0) {
    const head = yield* treeValues(view.git, headCommit);
    const disk = yield* treeValues(view.git, tree);
    const staged = new Map(index.entries.map(({ path, mode, oid }) => [path, `${mode} ${oid}`]));
    const lossy = stagedPaths.filter(
      (path) => staged.get(path) !== head.get(path) && staged.get(path) !== disk.get(path),
    );
    for (const path of stagedPaths) {
      if (staged.has(path)) continue;
      const item = yield* readWorktreePath(repo.pin.root, path);
      if (item?.isFile() === true || item?.isSymbolicLink() === true) lossy.push(path);
      if (
        item?.isDirectory() === true &&
        head.get(path)?.startsWith("160000 ") === true &&
        !index.entries.some((entry) => entry.path.startsWith(`${path}/`))
      ) {
        const names = yield* gitFs(
          () => readdir(pathBytes(repo.pin.root, path)),
          "Could not inspect a staged submodule deletion.",
        );
        if (names.length !== 0) lossy.push(path);
      }
    }
    if (lossy.length !== 0)
      return yield* repositoryError(
        "unrepresentable",
        "Some staged changes differ from both HEAD and the files on disk.",
        lossy.map(displayGitPath),
      );
  }
  return { ...snapshot, tree };
});

export const createGitPatch = Effect.fnUntraced(function* (
  host: InertGitHost,
  pin: GitWorktreePin,
  options: {
    readonly baseCommit: string;
    readonly maxBytes: number;
    readonly unchanged?: readonly { readonly path: string; readonly sha256: string }[];
  },
) {
  if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 0)
    return yield* repositoryError("too-large", "The patch byte limit is invalid.");
  const unchanged = options.unchanged ?? [];
  const repo = yield* pinnedGit(host, pin);
  const snapshot = yield* freeze(host, repo, { unchanged });
  const { headCommit, tree, view } = snapshot;
  const { raw } = snapshot.index;
  const { identity } = snapshot;
  const { baseCommit } = options;
  if (!(yield* completeCommit(view.git, baseCommit)))
    return yield* repositoryError("base-missing", "The patch base is not available as a complete commit.");
  const changed = "The checkout changed during patch export.";
  const recheck = Effect.scoped(
    Effect.gen(function* () {
      const current = yield* pinnedGit(host, pin);
      const end = yield* freeze(host, current, { unchanged });
      if (
        end.tree !== tree ||
        !end.index.raw.equals(raw) ||
        end.headCommit !== headCommit ||
        end.identity !== identity
      )
        return yield* repositoryError("unstable", changed);
      yield* recheckGitWorktreePin(pin);
    }).pipe(
      Effect.catchIf(
        ({ reason }) =>
          reason === "unrepresentable" ||
          reason === "unsupported-layout" ||
          reason === "commit-missing" ||
          reason === "git-redirected" ||
          reason === "not-a-repository",
        ({ paths }) => Effect.fail(repositoryError("unstable", changed, paths)),
      ),
    ),
  );
  const path = yield* stagePath(host, "patch");
  return yield* Effect.gen(function* () {
    const patch = yield* Effect.scoped(
      writeGitPayload(
        view.git.stream([
          "diff-tree",
          "-r",
          "-p",
          "--binary",
          "--full-index",
          "--no-renames",
          "--no-color",
          "--no-commit-id",
          "--no-ext-diff",
          "--no-textconv",
          "--ignore-submodules=none",
          "--src-prefix=a/",
          "--dst-prefix=b/",
          baseCommit,
          tree,
          "--",
        ]),
        { path, maxBytes: options.maxBytes },
        "unrepresentable",
      ),
    );
    const proof = view.index("patch-proof-index");
    yield* gitOutput(proof, ["read-tree", baseCommit]);
    if (patch.bytes !== 0) {
      const apply = yield* proof.run(["apply", "--cached", "--binary", "--whitespace=nowarn", "--", path]);
      if (apply.exitCode !== 0)
        return yield* gitExitError(apply, "Git could not apply the patch to its base.", "unrepresentable");
    }
    if ((yield* gitOutput(proof, ["write-tree"])).trim() !== tree)
      return yield* repositoryError(
        "unrepresentable",
        "The patch does not reproduce the frozen checkout tree.",
      );
    yield* recheck;
    return {
      ...patch,
      baseCommit,
      headCommit,
      recheck,
      omitted: [
        ...snapshot.untracked.map((path) => ({ kind: "untracked" as const, path: displayGitPath(path) })),
        ...snapshot.ignored.map((path) => ({ kind: "ignored" as const, path: displayGitPath(path) })),
      ],
    };
  }).pipe(
    Effect.onExit((exit) =>
      exit._tag === "Failure"
        ? gitFs(() => rm(path, { force: true }), "Could not discard the incomplete patch.").pipe(
            Effect.ignore,
          )
        : Effect.void,
    ),
  );
});

/** Check the project's ignore rules without running its hooks or consulting an untrusted fsmonitor. */
export const ignoredPatchDestination = Effect.fnUntraced(function* (
  host: InertGitHost,
  project: GitWorktreePin,
  path: string,
) {
  const repo = yield* pinnedGit(host, project);
  const head = yield* requireCommit(repo.refs, "HEAD", "The project has no usable HEAD commit.");
  const view = yield* openWorktreeView(host, repo, { head });
  const { original } = yield* copyWorktreeIndex(repo, view);
  // check-ignore rejects literal pathspec magic. Prefix the path so a leading colon stays data.
  const result = yield* original.run([
    "--no-literal-pathspecs",
    "check-ignore",
    "--quiet",
    "--",
    `./${path}`,
  ]);
  return result.exitCode === 0 && result.stderr === "";
}, Effect.scoped);
