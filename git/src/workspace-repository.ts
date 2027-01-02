import type { BigIntStats } from "node:fs";
import { chmod, mkdir, readFile, readlink, realpath, writeFile } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { mapFailures } from "@lando/sdk/command-result";
import { Effect, Exit } from "effect";
import { mountedFolders, undeletableFolders, unmount } from "./folder-deletion.ts";
import { copyRegular, openWorktreeView, personalSettings } from "./git-view.ts";
import { incompleteSource } from "./incomplete-history.ts";
import {
  type Git,
  type InertGitHost,
  alternateObjects,
  displayGitPath,
  gitBytes,
  gitFs,
  gitOutput,
  nulBytes,
  nulFields,
  optionalStat,
  pathBytes,
} from "./inert-git.ts";
import { type OwnedDirectory, openOwnedDirectory } from "./owned-directory.ts";
import { type FolderMove, hiddenFolderPath } from "./placement.ts";
import {
  type PrivateBuild,
  discardPrivateBuild,
  openPrivateBuild,
  placePrivateBuild,
} from "./private-build.ts";
import { isLiteralGitRef } from "./ref.ts";
import { worktreeSelectors } from "./repository-config.ts";
import { GitRepositoryError, repositoryError } from "./repository-error.ts";
import { readRemotes, seedRefs, workspaceConfig } from "./workspace-seed.ts";
import { copyWorktreeIndex } from "./worktree-index.ts";
import { readLfsFile, readLfsPointer, readWorktreePath } from "./worktree-paths.ts";
import {
  type GitWorktreePin,
  type PinnedGit,
  openGitWorktree,
  pinIdentity,
  pinnedGit,
  recheckGitWorktreePin,
  requireCommit,
  resolveCommit,
} from "./worktree-pin.ts";
import { snapshotTree } from "./worktree-removal-files.ts";
import { readSmallBlobs } from "./worktree-status.ts";

type WorkspaceLocation = {
  readonly path: string;
  /** Names one creation. The caller records it first, so a later process can tell what this one finished. */
  readonly token: string;
};

const tokenFile = "lando-workspace";
/** May hold work, so it is only put back or named in an error. The unfinished folder may be deleted unseen. */
const removalFolder = ({ path, token }: WorkspaceLocation) =>
  hiddenFolderPath(path, JSON.stringify(["removal", token]));
const unfinishedFolder = ({ path, token }: WorkspaceLocation) => hiddenFolderPath(path, token);

/** Cancelling stops the wait, not the write, so a cleanup would race an interrupted one. */
const writeGit = (...args: Parameters<typeof gitFs>) => Effect.uninterruptible(gitFs(...args));

const gitPath = (path: string) => path.split(sep).join("/");

const requireFullHistory = Effect.fnUntraced(function* (git: Git) {
  if ((yield* gitOutput(git, ["rev-parse", "--is-shallow-repository"])).trim() !== "false")
    return yield* new GitRepositoryError({
      reason: "incomplete-history",
      message: "The project is a shallow clone, so it does not hold its whole history.",
      remediation: "Run `git fetch --unshallow` in the project, then retry.",
    });
});

/** Refuse a shallow clone, which does not hold the whole history a workspace needs. */
export const requireCompleteHistory = (host: InertGitHost, pin: GitWorktreePin) =>
  Effect.scoped(Effect.flatMap(pinnedGit(host, pin), ({ refs }) => requireFullHistory(refs)));

const workspacePathConflict = (message: string, target: string) =>
  new GitRepositoryError({
    reason: "path-conflict",
    message,
    remediation: "Choose an unused folder outside the project.",
    paths: [target],
  });

const contains = (folder: string, path: string) => {
  const inside = relative(folder, path);
  return !(inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside));
};

const resolveWorkspaceLocation = Effect.fnUntraced(function* (path: string) {
  const input = resolve(path);
  const name = basename(input);
  const parent = yield* gitFs(
    () => realpath(dirname(input)),
    "The workspace's parent folder is unavailable.",
  );
  return { parent, name, target: join(parent, name) };
});

const resolveDestination = Effect.fnUntraced(function* ({ pin, config }: PinnedGit, path: string) {
  const { target } = yield* resolveWorkspaceLocation(path);
  const { root, commonDir } = pin;
  const hasMainCheckout = basename(commonDir) === ".git" && config.get("core.bare") !== "true";
  // Containers of an app can write everything in its checkout.
  if (
    [root, commonDir, ...(hasMainCheckout ? [dirname(commonDir)] : [])].some((dir) => contains(dir, target))
  )
    return yield* workspacePathConflict("The workspace folder is inside the project it copies.", target);
  if (yield* gitFs(() => optionalStat(target), "Could not check the workspace folder."))
    return yield* workspacePathConflict("The workspace folder already exists.", target);
  return target;
});

const sameEntry = async (one: string | Buffer, two: string | Buffer) => {
  const [a, b] = await Promise.all([optionalStat(one), optionalStat(two)]);
  if (a?.isSymbolicLink() && b?.isSymbolicLink())
    return (await readlink(one, "buffer")).equals(await readlink(two, "buffer"));
  if (!a?.isFile() || !b?.isFile() || a.size !== b.size) return false;
  return (await readFile(one)).equals(await readFile(two));
};

/**
 * Files that the disk does not give back the way Git wrote them, such as two names it cannot tell apart.
 *
 * Git also reports a file as changed when its attributes ask for other line endings than the commit holds,
 * as in any fresh clone. So write each reported file again, to its own place, and compare the two.
 */
const lostFiles = Effect.fnUntraced(function* (git: Git, folder: string, scratch: string) {
  const fields = nulFields(yield* gitBytes(git, ["status", "--porcelain=v1", "-z", "--no-renames"]));
  const changed = fields.filter((field) => !field.startsWith("?? ")).map((field) => field.slice(3));
  const lost = fields.filter((field) => field.startsWith("?? ")).map((field) => field.slice(3));
  if (changed.length === 0) return lost;
  yield* gitOutput(git, ["checkout-index", "-z", "--stdin", `--prefix=${gitPath(scratch)}/`], {
    stdin: nulBytes(changed),
  });
  for (const path of changed)
    if (
      !(yield* gitFs(
        () => sameEntry(pathBytes(folder, path), pathBytes(scratch, path)),
        "Could not verify the workspace's files.",
      ))
    )
      lost.push(path);
  return lost;
});

const appendExclude = (file: string, lines: readonly string[]) =>
  writeGit(async () => {
    const copied = (await optionalStat(file)) !== undefined;
    // The copy of a read-only file is read-only too.
    if (copied) await chmod(file, 0o644);
    const existing = copied ? await readFile(file, "utf8") : "";
    const separator = existing.length === 0 || existing.endsWith("\n") ? "" : "\n";
    await writeFile(file, `${separator}${lines.join("\n")}\n`, { flag: "a", mode: 0o644 });
  }, "Could not write the workspace's Git metadata.");

/**
 * Create a workspace: an ordinary Git repository with its own history, config and files. Nothing links it to
 * the project afterwards, so its containers cannot reach the project's repository, and moving or deleting
 * the project does not break it.
 *
 * It is built in a private session folder and appears at `path` in one step, complete or not at all. When
 * that move cannot work, it is built in a hidden folder beside `path`.
 */
export const createWorkspaceRepository = Effect.fnUntraced(function* <E = never, R = never>(
  options: WorkspaceLocation & {
    readonly host: InertGitHost;
    readonly source: GitWorktreePin;
    readonly branch: string;
    readonly commit: string;
    /** The `objects` of a quarantined bundle, when the project itself does not hold the commit. */
    readonly received?: string;
    /** Extra patterns for the new repository's `info/exclude`, after the project's own lines. */
    readonly exclude?: readonly string[];
    /** Runs in the unfinished folder after its files are verified, before it is published. */
    readonly prepare?: (folder: string) => Effect.Effect<void, E, R>;
  },
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const { host, branch, commit, token } = options;
      if (!isLiteralGitRef(branch) || branch.startsWith("refs/") || branch === "HEAD")
        return yield* repositoryError("ref-conflict", "Choose a valid branch name.");
      const repo = yield* pinnedGit(host, options.source);
      const path = yield* resolveDestination(repo, options.path);
      yield* requireFullHistory(repo.refs);
      const hidden = unfinishedFolder({ path, token });
      const destinationName = basename(path);
      const received = options.received === undefined ? [] : [JSON.stringify(gitPath(options.received))];
      const borrowed = (...objects: readonly string[]) => ({
        GIT_ALTERNATE_OBJECT_DIRECTORIES: objects.join(delimiter),
      });
      const source = repo.git({ ...worktreeSelectors(repo.pin), ...borrowed(...received) });
      const remotes = yield* readRemotes(repo);
      const handles: OwnedDirectory[] = [];
      yield* Effect.addFinalizer(() =>
        Effect.forEach(handles, (directory) => directory.close, { discard: true }).pipe(Effect.ignore),
      );
      const destinationParent = yield* openOwnedDirectory(dirname(path));
      handles.push(destinationParent);
      let build: PrivateBuild | undefined;
      yield* Effect.gen(function* () {
        const selected = yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const opened = yield* openPrivateBuild({
              destinationParent,
              hidden,
              session: repo.directory,
              handles,
              mode: 0o755,
              errors: {
                destinationFailure: (error) => error,
                buildFolderNotDirectory: () =>
                  repositoryError(
                    "path-conflict",
                    "The unfinished workspace folder is not its own real directory.",
                    [hidden],
                  ),
              },
            });
            build = opened;
            return opened;
          }),
        );
        const folder = selected.path;
        const gitDir = join(folder, ".git");
        const selectors = {
          GIT_DIR: gitDir,
          GIT_WORK_TREE: folder,
          ...(yield* personalSettings(host, repo, join(repo.directory, "personal"))),
        };
        const fresh = repo.git(selectors);
        const packer = repo.git({
          ...selectors,
          ...borrowed(alternateObjects(repo.pin.commonDir), ...received),
        });
        yield* gitOutput(repo.git(), [
          "init",
          "--quiet",
          "--template=",
          `--object-format=${repo.objectFormat}`,
          `--initial-branch=${branch}`,
          folder,
        ]);
        if ((yield* resolveCommit(source, commit)) !== commit)
          return yield* repositoryError("commit-missing", "The project does not hold the requested commit.");
        const { refs, links, upstream } = yield* seedRefs(source, { ...repo, branch, commit, remotes });
        yield* gitOutput(
          packer,
          [
            "pack-objects",
            "--quiet",
            "--revs",
            "--delta-base-offset",
            join(gitDir, "objects", "pack", "pack"),
          ],
          { stdin: `${[...new Set(refs.values())].join("\n")}\n` },
          "incomplete-history",
        ).pipe(mapFailures((error) => incompleteSource(repo, error)));
        yield* recheckGitWorktreePin(repo.pin);
        const config = yield* workspaceConfig(repo, remotes, upstream);
        yield* writeGit(async () => {
          await writeFile(join(gitDir, "config"), config, { flag: "a" });
          await writeFile(
            join(gitDir, "packed-refs"),
            [...refs].map(([ref, id]) => `${id} ${ref}\n`).join(""),
            { mode: 0o644 },
          );
          for (const [ref, target] of links) {
            await mkdir(dirname(join(gitDir, ref)), { recursive: true, mode: 0o755 });
            await writeFile(join(gitDir, ref), `ref: ${target}\n`, { mode: 0o644 });
          }
          await mkdir(join(gitDir, "info"), { recursive: true, mode: 0o755 });
          await writeFile(join(gitDir, tokenFile), `${token}\n`, { mode: 0o644 });
        }, "Could not write the workspace's Git metadata.");
        for (const name of ["exclude", "attributes"])
          yield* copyRegular(join(repo.pin.commonDir, "info", name), join(gitDir, "info", name));
        if ((options.exclude ?? []).length !== 0)
          yield* appendExclude(join(gitDir, "info", "exclude"), options.exclude ?? []);
        // Only the new repository's own objects are in reach here.
        yield* gitOutput(fresh, ["read-tree", "--reset", "-u", commit]);
        const lost = yield* lostFiles(fresh, folder, join(repo.directory, "rewritten"));
        if (lost.length !== 0)
          return yield* repositoryError(
            "disk-unsupported",
            "The disk cannot hold these files the way Git recorded them.",
            lost.map(displayGitPath),
          );
        if (options.prepare !== undefined) yield* options.prepare(folder);
        // Git writes into a folder beside the destination by path, so files can land elsewhere when it is swapped.
        if (selected.beside && (yield* gitOutput(fresh, ["ls-files", "--deleted", "-z"])) !== "")
          return yield* repositoryError(
            "unstable",
            "Files are missing from the new workspace because its build folder changed.",
            [folder],
          );
        yield* Effect.uninterruptible(
          placePrivateBuild({
            build: selected,
            destinationParent,
            destinationName,
            errors: {
              movedFolderChanged: () =>
                repositoryError("unstable", "The workspace folder changed while it was being built.", [path]),
              destinationExists: () =>
                repositoryError("path-conflict", "The workspace folder already exists.", [path]),
              crossDevice: () =>
                repositoryError(
                  "git-failed",
                  "Could not move the workspace into place because the destination is on another file system.",
                  [folder],
                ),
              filesOpen: () =>
                repositoryError(
                  "git-failed",
                  "Windows could not move the workspace into place because another program has its files open.",
                  [folder],
                ),
            },
          }),
        );
      }).pipe(
        Effect.onError(() =>
          discardPrivateBuild(build).pipe(
            Effect.catch(() =>
              Effect.logWarning("Could not remove an unfinished workspace.", { folder: hidden }),
            ),
          ),
        ),
      );
      return (yield* openGitWorktree(host, path)).pin;
    }),
  );
});

const recordsToken = (path: string, token: string) =>
  gitFs(async () => {
    const proof = join(path, ".git", tokenFile);
    const info = await optionalStat(proof);
    return info?.isFile() === true && info.size <= 1024n && (await readFile(proof, "utf8")) === `${token}\n`;
  }, "Could not check who created the workspace folder.");

/**
 * What is at a workspace's path: the workspace this token created, nothing, or something else. Lando creates a
 * folder there, so a link is never that workspace, even when it leads to a folder with the token.
 */
export const findWorkspaceRepository = (host: InertGitHost, { path, token }: WorkspaceLocation) =>
  Effect.scoped(
    Effect.gen(function* () {
      const info = yield* gitFs(() => optionalStat(path), "Could not check the workspace folder.");
      if (info === undefined) return { state: "absent" } as const;
      if (info.isSymbolicLink()) return { state: "linked" } as const;
      if (!(yield* recordsToken(path, token))) return { state: "foreign" } as const;
      return { state: "created", pin: (yield* openGitWorktree(host, path)).pin } as const;
    }),
  );

const matchesDirectory = (info: BigIntStats | undefined, identity: GitWorktreePin["rootIdentity"]) => {
  if (info?.isDirectory() !== true) return false;
  const { inode, birthtime } = pinIdentity(info);
  return inode === identity.inode && birthtime === identity.birthtime;
};

const isPinned = (info: BigIntStats | undefined, pin: GitWorktreePin) =>
  matchesDirectory(info, pin.rootIdentity);

/** A read-only observation. Never look for a creation token through a replacement folder or .git link. */
export const inspectWorkspaceFolder = Effect.fnUntraced(function* (pin: GitWorktreePin, token: string) {
  const info = yield* gitFs(() => optionalStat(pin.root), "Could not check the workspace folder.");
  if (info === undefined) return "missing" as const;
  if (!isPinned(info, pin)) return "replaced" as const;
  const git = yield* gitFs(
    () => optionalStat(join(pin.root, ".git")),
    "Could not check the workspace's .git folder.",
  );
  if (!matchesDirectory(git, pin.gitDirIdentity)) return "replaced" as const;
  return (yield* recordsToken(pin.root, token)) ? ("present" as const) : ("unverified" as const);
});

/**
 * What a removal finds at a workspace's path. The folder is the workspace when it is the pinned one and records
 * the token. Without a pin, because the creation died before it was saved, the token alone decides.
 */
export const locateWorkspaceRepository = (host: InertGitHost, workspace: RemovedWorkspace) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { path, token, pin } = workspace;
      const info = yield* gitFs(() => optionalStat(path), "Could not check the workspace folder.");
      if (info === undefined) return { state: "absent" } as const;
      const recorded = yield* recordsToken(path, token);
      if (pin === undefined ? !recorded : !recorded && !isPinned(info, pin))
        return { state: "foreign" } as const;
      if (pin === undefined)
        return { state: "created", pin: (yield* openGitWorktree(host, path)).pin } as const;
      return recorded && isPinned(info, pin)
        ? ({ state: "created", pin } as const)
        : ({ state: "replaced" } as const);
    }),
  );

/** Remove what an interrupted creation left beside `path`. A finished workspace is never touched. */
export const discardUnfinishedWorkspace = (location: WorkspaceLocation) =>
  Effect.scoped(
    Effect.gen(function* () {
      if (
        (yield* gitFs(
          () => optionalStat(dirname(resolve(location.path))),
          "Could not inspect the workspace's parent folder.",
        )) === undefined
      )
        return;
      const resolved = yield* resolveWorkspaceLocation(location.path);
      const hidden = unfinishedFolder({ path: resolved.target, token: location.token });
      const parent = yield* openOwnedDirectory(resolved.parent);
      yield* Effect.addFinalizer(() => parent.close);
      yield* parent.remove(basename(hidden));
    }),
  );

const undeletableWorkspace = (path: string, folders: readonly string[]) => {
  const named = folders.slice(0, 3).map((folder) => JSON.stringify(folder));
  const more = folders.length > 3 ? ` and ${folders.length - 3} more` : "";
  return new GitRepositoryError({
    reason: "git-failed",
    message: `Another user owns folders in the workspace, so Lando cannot delete them: ${named.join(", ")}${more}.`,
    remediation: `Run \`sudo chown -R ${process.getuid?.()}:${process.getgid?.()} '${path.replaceAll("'", `'\\''`)}'\`, then retry.`,
    paths: [...folders],
  });
};

const mountedWorkspace = (folders: readonly string[]) =>
  new GitRepositoryError({
    reason: "git-failed",
    message: `Another file system is mounted in the workspace: ${folders.map((folder) => JSON.stringify(folder)).join(", ")}. Deleting the folder would delete the files there.`,
    remediation: unmount(folders),
    paths: [...folders],
  });

const keptWorkspace = (folder: string, why: string) =>
  new GitRepositoryError({
    reason: "path-conflict",
    message: `The folder ${JSON.stringify(folder)} may hold files of a workspace that was being removed. ${why}`,
    remediation: `Save what you need from ${JSON.stringify(folder)}, delete that folder, then retry.`,
    paths: [folder],
  });

const requireMoved = Effect.fnUntraced(function* (moved: FolderMove) {
  if (moved === "moved") return;
  return yield* repositoryError(
    "git-failed",
    moved === "files-open"
      ? "Another program has its files open."
      : "Its hidden folder is on another file system.",
  );
});

type RemovedWorkspace = WorkspaceLocation & { readonly pin?: GitWorktreePin };

/** Put back a folder that a killed removal moved and did not verify. It can hold work made meanwhile. */
const restoreRemovalFolder = Effect.fnUntraced(function* (
  parent: OwnedDirectory,
  { path, token, pin }: RemovedWorkspace,
) {
  const removal = removalFolder({ path, token });
  const left = yield* parent.stat(basename(removal));
  if (left === undefined) return;
  if (pin === undefined ? !(yield* recordsToken(removal, token)) : !isPinned(left, pin))
    return yield* keptWorkspace(removal, "It is not the folder Lando moved there.");
  yield* putBack(parent, { path, token });
});

const putBack = (parent: OwnedDirectory, { path, token }: WorkspaceLocation) => {
  const name = basename(path);
  const removal = removalFolder({ path, token });
  return Effect.gen(function* () {
    if ((yield* parent.stat(name)) !== undefined)
      return yield* repositoryError("path-conflict", `Something else is at ${JSON.stringify(path)}.`);
    yield* requireMoved(yield* parent.move(basename(removal), parent, name));
  }).pipe(
    mapFailures((error) => keptWorkspace(removal, error.message)),
    Effect.uninterruptible,
  );
};

/**
 * Put the workspace back in its place after a killed removal, so that it can be inspected again. The caller
 * makes sure that no removal runs. Nothing happens when no removal was killed halfway.
 */
export const restoreWorkspaceRepository = (workspace: RemovedWorkspace) =>
  Effect.scoped(
    Effect.gen(function* () {
      const exists = yield* gitFs(
        () => optionalStat(dirname(resolve(workspace.path))),
        "Could not inspect the workspace's parent folder.",
      );
      if (exists === undefined) return;
      const { parent: folder, target } = yield* resolveWorkspaceLocation(workspace.path);
      const parent = yield* Effect.acquireRelease(openOwnedDirectory(folder), ({ close }) => close);
      yield* restoreRemovalFolder(parent, { ...workspace, path: target });
    }),
  );

export type UninitializedWorkspaceContent = {
  readonly submodules: readonly string[];
  readonly lfsFiles: readonly string[];
};

const hasAttributeRules = (path: string) =>
  gitFs(async () => {
    if ((await optionalStat(path))?.isFile() !== true) return false;
    const text = await readFile(path, "utf8");
    return text.split(/\r?\n/u).some((line) => {
      const trimmed = line.trim();
      return trimmed !== "" && !trimmed.startsWith("#");
    });
  }, "Could not inspect workspace Git attributes.");

const detectUninitializedLfsFiles = Effect.fnUntraced(function* (
  root: string,
  view: Effect.Success<ReturnType<typeof openWorktreeView>>,
  regular: readonly { readonly path: string; readonly oid: string }[],
) {
  if (regular.length === 0) return [] as readonly string[];
  const hasTreeAttributes = regular.some(
    ({ path }) => path === ".gitattributes" || path.endsWith("/.gitattributes"),
  );
  const hasAttributes =
    hasTreeAttributes ||
    (yield* hasAttributeRules(join(view.dir, "info", "attributes"))) ||
    (yield* hasAttributeRules(join(view.dir, "xdg", "git", "attributes")));
  if (!hasAttributes) return [] as readonly string[];
  const attributes = nulFields(
    yield* gitBytes(view.git, ["check-attr", "-z", "--stdin", "filter"], {
      stdin: nulBytes(regular.map(({ path }) => path)),
    }),
  );
  if (attributes.length !== regular.length * 3) return [] as readonly string[];
  const lfsCandidates = [];
  for (const [at, entry] of regular.entries()) {
    if (attributes[at * 3] === entry.path && attributes[at * 3 + 2] === "lfs") lfsCandidates.push(entry);
  }
  if (lfsCandidates.length === 0) return [] as readonly string[];
  const blobs = yield* readSmallBlobs(
    view.git,
    lfsCandidates.map(({ oid }) => oid),
  );
  const lfsFiles: string[] = [];
  for (const entry of lfsCandidates) {
    const pointer = readLfsPointer(blobs.get(entry.oid)?.toString("latin1") ?? "");
    if (pointer === undefined) continue;
    const state = yield* readLfsFile(root, entry.path, pointer).pipe(
      Effect.orElseSucceed(() => "other" as const),
    );
    if (state === "pointer") lfsFiles.push(displayGitPath(entry.path));
  }
  return lfsFiles.sort();
});

/**
 * Inspects a workspace checkout in a private Git view (generated config, copied index, and
 * `O_NOFOLLOW`-copied attributes) for unpopulated submodules (gitlinks without `.git`) and
 * unexpanded Git LFS pointer files so callers can tell the user how to populate them.
 */
export const uninitializedWorkspaceContent = (host: InertGitHost, pin: GitWorktreePin) =>
  Effect.scoped(
    Effect.gen(function* () {
      const repo = yield* pinnedGit(host, pin);
      const head = yield* requireCommit(repo.refs, "HEAD", "The workspace has no usable HEAD commit.");
      const view = yield* openWorktreeView(host, repo, { head });
      const { entries } = yield* copyWorktreeIndex(repo, view);

      const submodules: string[] = [];
      const regular = [];
      for (const entry of entries) {
        if (entry.stage !== "0") continue;
        if (entry.mode === "160000") {
          const marker = yield* readWorktreePath(repo.pin.root, `${entry.path}/.git`).pipe(
            Effect.map((info) => ({ ok: true as const, present: info !== undefined })),
            Effect.orElseSucceed(() => ({ ok: false as const, present: true })),
          );
          if (marker.ok && !marker.present) submodules.push(displayGitPath(entry.path));
        } else if (entry.mode === "100644" || entry.mode === "100755") {
          regular.push(entry);
        }
      }

      // Isolate the advisory LFS probe so a check-attr/blob error never hides discovered submodules.
      const lfsFiles = yield* detectUninitializedLfsFiles(repo.pin.root, view, regular).pipe(
        Effect.orElseSucceed(() => [] as readonly string[]),
      );

      return {
        submodules: submodules.sort(),
        lfsFiles,
      } satisfies UninitializedWorkspaceContent;
    }),
  );

/** Where a removal and a creation can leave a hidden folder beside a workspace's path. */
export const hiddenWorkspacePaths = (location: WorkspaceLocation) => ({
  removal: removalFolder(location),
  disposable: unfinishedFolder(location),
});

/** Which of a workspace's hidden folders are there. */
export const hiddenWorkspaceFolders = Effect.fnUntraced(function* (location: WorkspaceLocation) {
  const exists = (path: string) =>
    gitFs(() => optionalStat(path), "Could not check the workspace's hidden folders.").pipe(
      Effect.map((info) => info !== undefined),
    );
  const { removal, disposable } = hiddenWorkspacePaths(location);
  return { removal: yield* exists(removal), disposable: yield* exists(disposable) };
});

/**
 * Delete the workspace that `pin` and `token` name. `check` decides whether it may go. It runs while the
 * folder is in its place, and any change after it started keeps the workspace.
 *
 * Run it again after a kill: it puts back what was moved but not verified, and checks that again. A folder
 * that is not this workspace is left alone.
 */
export const removeWorkspaceRepository = Effect.fnUntraced(function* <E, R>({
  pin,
  token,
  check,
}: {
  readonly pin: GitWorktreePin;
  readonly token: string;
  readonly check: Effect.Effect<unknown, E, R>;
}) {
  const path = pin.root;
  const name = basename(path);
  const removal = removalFolder({ path, token });
  const removalName = basename(removal);
  const disposable = unfinishedFolder({ path, token });
  const disposableName = basename(disposable);
  const named = (folder: string, action: string) =>
    mapFailures(
      (error: GitRepositoryError) =>
        new GitRepositoryError({
          reason: error.reason,
          message: `Lando could not ${action} ${JSON.stringify(folder)}. ${error.message}`,
          remediation: error.remediation,
          paths: [folder],
        }),
    );
  yield* Effect.scoped(
    Effect.gen(function* () {
      const parentPath = dirname(path);
      if (
        (yield* gitFs(() => optionalStat(parentPath), "Could not inspect the workspace's parent folder.")) ===
        undefined
      )
        return;
      const parent = yield* Effect.acquireRelease(openOwnedDirectory(parentPath), ({ close }) => close);
      const move = (from: string, to: string) =>
        Effect.flatMap(parent.move(from, parent, to), requireMoved).pipe(named(path, "move"));
      const dispose = parent.remove(disposableName).pipe(named(disposable, "delete"));
      yield* restoreRemovalFolder(parent, { path, token, pin });
      yield* dispose;
      const pinned = isPinned(yield* parent.stat(name), pin);
      const recorded = yield* recordsToken(yield* parent.childPath(name), token);
      if (!pinned && !recorded) return;
      if (!pinned || !recorded)
        return yield* new GitRepositoryError({
          reason: "git-redirected",
          message: `The folder ${JSON.stringify(path)} is not the workspace that was created there.`,
          remediation: `Move ${JSON.stringify(path)} away, then retry.`,
          paths: [path],
        });
      yield* recheckGitWorktreePin(pin);
      const mounted = yield* mountedFolders(path);
      if (mounted.length > 0) return yield* mountedWorkspace(mounted);
      const undeletable = yield* undeletableFolders(path);
      if (undeletable.length > 0) return yield* undeletableWorkspace(path, undeletable);
      const before = yield* snapshotTree(path);
      yield* check;
      yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          yield* move(name, removalName);
          const verified = yield* restore(snapshotTree(removal, path)).pipe(
            Effect.filterOrFail(
              (after) => after === before,
              () => repositoryError("unstable", "The workspace changed while it was being removed.", [path]),
            ),
            // The move takes a mount along. An empty one does not show in the snapshot.
            Effect.andThen(mountedFolders(removal)),
            Effect.filterOrFail(
              (mounted) => mounted.length === 0,
              (mounted) => mountedWorkspace(mounted.map((folder) => join(path, relative(removal, folder)))),
            ),
            Effect.andThen(move(removalName, disposableName)),
            Effect.exit,
          );
          if (Exit.isFailure(verified)) {
            yield* putBack(parent, { path, token });
            return yield* verified;
          }
          yield* dispose;
        }),
      );
    }),
  );
});
