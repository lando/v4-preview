import { readdir, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { mapFailures } from "@lando/sdk/command-result";
import { isErrnoCode } from "@lando/sdk/errno";
import { AppWorktreeError } from "@lando/sdk/errors";
import { ProcessRunner } from "@lando/sdk/services";
import { Effect, Exit, Result } from "effect";
import { mountedFolders, unmount } from "./folder-deletion.ts";
import { type InertGitHost, gitFs, optionalStat, readSmallText } from "./inert-git.ts";
import { type OwnedDirectory, openOwnedDirectory } from "./owned-directory.ts";
import { hiddenFolderFor, removalFolderFor } from "./placement.ts";
import { GitRepositoryError } from "./repository-error.ts";
import {
  type WorktreeIncarnation,
  incarnationFiles,
  verifyWorktreeIncarnationAt,
  worktreeIncarnation,
} from "./worktree-incarnation.ts";
import { inspectRemovalWorktree } from "./worktree-inspection.ts";
import type { IgnoreReceipt } from "./worktree-paths.ts";
import { openGitWorktree } from "./worktree-pin.ts";
import {
  type ManagedWorktreeLocalProof,
  managedLocalReceipt,
  snapshotEntry,
  snapshotTree,
  worktreeFilesDirty,
  worktreeFilteredFiles,
} from "./worktree-removal-files.ts";
import {
  type GitWorktree,
  isObjectId,
  linkedWorktreeGitDir,
  removeNewline,
  samePath,
  underPath,
  worktreeGit,
  worktreeGitFailure,
  worktreeProblem,
  worktreeRepositoryWith,
} from "./worktree-repository.ts";
import { requireNoWorktreeSubmodules } from "./worktree-submodules.ts";

type RemoveWorktree = {
  readonly root: string;
  readonly target: GitWorktree;
  readonly force: boolean;
  /** The caller verified this exact snapshot's worktree ownership marker and body digest. */
  readonly managedLocal?: ManagedWorktreeLocalProof;
  readonly reviewed?: WorktreeIncarnation;
};

type RemovalTarget = {
  readonly path: string;
  readonly commonDir: string;
  readonly gitDir: string;
  readonly records: readonly string[];
};

const removalAdvice =
  "Inspect the checkout and remove it with `git worktree remove`, or pass `--force` to remove it without checking for local changes.";

const removalPinError = (error: GitRepositoryError) => {
  const remediation =
    error.reason === "git-redirected" ? removalAdvice : `${error.remediation} ${removalAdvice}`;
  return new GitRepositoryError({
    reason: error.reason,
    message: error.message,
    remediation,
    ...(error.paths === undefined ? {} : { paths: error.paths }),
  });
};

const changedWorktree = (path: string) =>
  worktreeProblem(path, {
    reason: "changed",
    message: "The selected path is not the same linked Git worktree.",
    remediation: "List worktrees again and inspect the selected checkout before retrying.",
  });

const snapshotRemoval = Effect.fnUntraced(function* (
  root: string,
  gitDir: string,
  home: string,
): Effect.fn.Return<{ readonly tree: string; readonly meta: string }, GitRepositoryError> {
  const tree = yield* snapshotTree(root, home);
  const meta = new Bun.CryptoHasher("sha256");
  yield* gitFs(async () => {
    for (const name of ["HEAD", "index", "logs/HEAD", "locked", "gitdir"]) {
      try {
        meta.update((await snapshotEntry(join(gitDir, ...name.split("/")), name, true)).text);
      } catch (cause) {
        if (isErrnoCode(cause, "ENOENT") || isErrnoCode(cause, "ENOTDIR"))
          meta.update(JSON.stringify([name, "missing"]));
        else throw cause;
      }
    }
  }, "Could not inspect the checkout's files.");
  return { tree, meta: meta.digest("hex") };
});

const keptFiles = (path: string, folder: string) =>
  worktreeProblem(path, {
    reason: "dirty",
    message: `The checkout's files are at ${JSON.stringify(folder)}, and Git still lists it as a worktree.`,
    remediation: `Keep ${JSON.stringify(folder)} and inspect \`git worktree list --porcelain\`. Move any conflicting folder to a safe location before retrying.`,
  });

const moveAsideFailure = (path: string, detail: string | undefined, cause?: unknown) =>
  new AppWorktreeError({
    path,
    reason: "git-failed",
    message: `The checkout could not be moved aside; it is still in place.${detail === undefined ? "" : ` ${detail}`}`,
    remediation:
      "Check permissions on the parent folder of the checkout, or pass `--force` to remove the checkout and discard its changes.",
    ...(cause === undefined ? {} : { cause }),
  });

const folderAt = (path: string) => `the folder at ${JSON.stringify(path)}`;
const recordAt = (gitDir: string) => `the worktree record at ${JSON.stringify(gitDir)}`;

const leftoverFailure = (path: string, left: readonly string[], cause: GitRepositoryError) =>
  new AppWorktreeError({
    path,
    reason: cause.reason,
    message: `Lando could not delete ${left.join(" and ")}. ${cause.message}`,
    remediation: `Check its permissions, delete ${left.join(" and ")}, then run \`git worktree prune\`.`,
    cause,
  });

const buildFolderProblem = (path: string, build: string, message: string) =>
  worktreeProblem(path, {
    reason: "dirty",
    message: `${message} ${JSON.stringify(build)}.`,
    remediation: `Inspect and remove ${JSON.stringify(build)}, then retry.`,
  });

const markerPrefix = "lando-removal-";

const uncertainCheckout = (path: string, build: string) =>
  worktreeProblem(path, {
    reason: "worktree-changed",
    message: `Cannot verify the original checkout at ${JSON.stringify(build)}.`,
    remediation:
      "Keep the hidden folders and inspect the worktree registration. To select another checkout, use its exact path.",
  });

// The original may still be here even when a copy at the destination makes Git
// list a healthy worktree. Never clear it as an unfinished create.
const checkBuildFolder = Effect.fnUntraced(function* (path: string, build: string, admin: string) {
  const occupied = yield* gitFs(async () => {
    if (!(await optionalStat(build))?.isDirectory()) return false;
    return (
      (await optionalStat(join(build, ".git"))) !== undefined ||
      (await readdir(admin)).some((name) => name.startsWith(markerPrefix))
    );
  }, "Could not inspect the worktree's build folder.");
  if (occupied) return yield* uncertainCheckout(path, build);
});

const clearBuildFolder = Effect.fnUntraced(function* (
  path: string,
  parent: OwnedDirectory,
  name: string,
  build: string,
  admin: string,
) {
  const existing = yield* parent.stat(name).pipe(Effect.result);
  if (existing._tag === "Failure")
    return yield* Effect.fail(buildFolderProblem(path, build, "The worktree's build folder at"));
  if (existing.success === undefined) return;
  if (!existing.success.isDirectory() || existing.success.isSymbolicLink())
    return yield* Effect.fail(buildFolderProblem(path, build, "The worktree's build folder at"));
  yield* checkBuildFolder(path, build, admin);
  const cleared = yield* parent.remove(name).pipe(Effect.result);
  if (cleared._tag === "Failure")
    return yield* Effect.fail(
      buildFolderProblem(path, build, "Could not clear the worktree's build folder at"),
    );
});

const removalFailure = (path: string) => (error: GitRepositoryError) => {
  if (error.reason !== "too-large") return worktreeGitFailure(path)(error);
  return new AppWorktreeError({
    path,
    reason: error.reason,
    message: error.message,
    remediation: removalAdvice,
    cause: error,
  });
};

const findRemovable = Effect.fnUntraced(function* (host: InertGitHost, input: RemoveWorktree) {
  const { root, target, force } = input;
  const path = target.path;
  const { runner, commonDir, records } = yield* worktreeRepositoryWith(host.runner, root);
  const actual = records.find((record) => record.path === path);
  if (actual?.main || target.main)
    return yield* worktreeProblem(path, {
      reason: "main-checkout",
      message: "The repository's main checkout cannot be removed as a worktree.",
      remediation: "Select a linked worktree instead.",
    });
  if (actual?.locked)
    return yield* worktreeProblem(path, {
      reason: "locked",
      message: "Git has locked this worktree against removal.",
      remediation: "Inspect why the worktree is locked and explicitly unlock it with Git before retrying.",
    });
  if (actual?.prunable)
    return yield* worktreeProblem(path, {
      reason: "stale-worktree",
      message: "The selected worktree's Git record is stale.",
      remediation: "Inspect the checkout and repair or prune the Git worktree record before retrying.",
    });
  if (actual === undefined || actual.head !== target.head || actual.branch !== target.branch)
    return yield* changedWorktree(path);
  const gitDir = yield* linkedWorktreeGitDir(path, commonDir, worktreeGit(runner, path));
  if (gitDir === undefined) return yield* changedWorktree(path);
  if (records.some((record) => underPath(path, record.path)))
    return yield* worktreeProblem(path, {
      reason: "nested-worktree",
      message: "This checkout contains another registered Git worktree.",
      remediation: "Move or remove the nested worktree before retrying.",
    });
  const paths = records.map((record) => record.path);
  yield* checkBuildFolder(path, hiddenFolderFor(path, paths, commonDir), gitDir);
  const mounted = yield* mountedFolders(path);
  if (mounted.length > 0)
    return yield* worktreeProblem(path, {
      reason: "not-deletable",
      message: `Another file system is mounted in this checkout: ${mounted.join(", ")}. Deleting the checkout would delete the files there.`,
      remediation: unmount(mounted),
    });
  return {
    path,
    commonDir,
    gitDir,
    records: paths,
    force,
  };
});

const inspectRemovable = Effect.fnUntraced(function* (
  host: InertGitHost,
  input: RemoveWorktree,
  target: RemovalTarget,
) {
  const { path, commonDir, gitDir } = target;
  const checkout = worktreeGit(host.runner, path);
  const files = yield* checkout.checked(["ls-files", "-v", "--stage", "-z"]);
  yield* requireNoWorktreeSubmodules({ path, gitDir, git: checkout }, files);
  if (/(?:^|\0)[a-zS] /u.test(files))
    return yield* worktreeProblem(path, {
      reason: "dirty",
      message: "The worktree has changes or index entries that hide changes.",
      remediation: "Preserve or review the changes before retrying, or pass --force to discard them.",
    });
  // The common directory's HEAD belongs to the main checkout, even if the
  // caller is a different linked worktree or the main checkout is detached.
  const git = worktreeGit(host.runner, input.root);
  const mainHead = removeNewline(
    yield* git.checked(["--git-dir", commonDir, "rev-parse", "--verify", "HEAD^{commit}"]),
  );
  if (!isObjectId(mainHead)) return yield* changedWorktree(path);
  const ancestor = yield* git.run(["merge-base", "--is-ancestor", input.target.head, mainHead]);
  if (ancestor.exitCode !== 0)
    return yield* worktreeProblem(path, {
      reason: "unmerged",
      message: "The worktree's HEAD is not known to be merged into the main checkout's HEAD.",
      remediation: "Merge or preserve its commits before retrying, or pass --force to remove its checkout.",
    });
  const unchanged: IgnoreReceipt[] =
    input.managedLocal === undefined ? [] : [yield* managedLocalReceipt(path, input.managedLocal)];
  const { inspection } = yield* Effect.scoped(
    Effect.gen(function* () {
      const repo = yield* Effect.result(openGitWorktree(host, path));
      if (Result.isFailure(repo)) {
        const error = repo.failure;
        if (
          error.reason !== "git-redirected" &&
          error.reason !== "unsupported-layout" &&
          error.reason !== "not-a-repository"
        )
          return yield* Effect.fail(error);
        const verified = yield* (
          input.reviewed === undefined
            ? worktreeIncarnation(input.target, commonDir, undefined, gitDir).pipe(Effect.as(true))
            : verifyWorktreeIncarnationAt(input.target, input.reviewed, gitDir).pipe(Effect.as(true))
        ).pipe(
          Effect.catch(() => Effect.succeed(false)),
          Effect.provideService(ProcessRunner, host.runner),
        );
        if (!verified) return yield* changedWorktree(path);
        return yield* Effect.fail(removalPinError(error));
      }
      const inspected = yield* inspectRemovalWorktree(host, repo.success, { unchanged }).pipe(
        Effect.catchIf(
          (error) => error.reason === "git-redirected" || error.reason === "unstable",
          (error) =>
            input.reviewed === undefined
              ? Effect.fail(error)
              : verifyWorktreeIncarnationAt(input.target, input.reviewed, gitDir).pipe(
                  Effect.andThen(Effect.fail(error)),
                ),
        ),
      );
      return { inspection: inspected };
    }),
  );
  if (inspection.headCommit !== input.target.head) return yield* changedWorktree(path);
  if (
    inspection.changed.length !== 0 ||
    inspection.untracked.length !== 0 ||
    inspection.ignored.length !== 0 ||
    inspection.operation !== undefined
  ) {
    const onlyFiltered =
      inspection.changed.length !== 0 &&
      inspection.untracked.length === 0 &&
      inspection.ignored.length === 0 &&
      inspection.operation === undefined &&
      inspection.blockedFilters.length !== 0 &&
      inspection.changed.every((file) => inspection.blockedFilters.some(({ path }) => path === file));
    return yield* onlyFiltered ? worktreeFilteredFiles(path) : worktreeFilesDirty(path);
  }
});

const withRemovalFailures = <A, E>(path: string, effect: Effect.Effect<A, E | GitRepositoryError>) =>
  effect.pipe(
    mapFailures((error) => (error instanceof GitRepositoryError ? removalFailure(path)(error) : error)),
  );

export const requireRemovableWorktree = (host: InertGitHost, input: RemoveWorktree) =>
  withRemovalFailures(input.target.path, findRemovable(host, input)).pipe(
    Effect.flatMap((record) =>
      record.force
        ? Effect.void
        : withRemovalFailures(input.target.path, inspectRemovable(host, input, record)),
    ),
    Effect.asVoid,
  );

const acquireOwned = (opened: Effect.Effect<OwnedDirectory, GitRepositoryError>) =>
  Effect.acquireRelease(opened, (directory) => directory.close);
const acquireDirectory = (path: string) => acquireOwned(openOwnedDirectory(path));

const removeForced = (target: GitWorktree, reviewed: WorktreeIncarnation, record: RemovalTarget) =>
  Effect.scoped(
    Effect.gen(function* () {
      const parent = yield* acquireDirectory(dirname(record.path));
      const worktrees = yield* acquireDirectory(join(record.commonDir, "worktrees"));
      const recordId = basename(record.gitDir);
      const recordDir = yield* acquireOwned(worktrees.openDirectory(recordId));
      yield* verifyWorktreeIncarnationAt(target, reviewed, record.gitDir);
      const folder = yield* parent.remove(basename(record.path)).pipe(Effect.result);
      // Like Git, drop the record even when some files cannot be deleted. The next destroy would refuse it as stale.
      const registration = yield* recordDir
        .unlink("gitdir")
        .pipe(Effect.andThen(recordDir.close), Effect.andThen(worktrees.remove(recordId)), Effect.result);
      const failed = [
        ...(Result.isFailure(folder) ? [{ left: folderAt(record.path), cause: folder.failure }] : []),
        ...(Result.isFailure(registration)
          ? [{ left: recordAt(record.gitDir), cause: registration.failure }]
          : []),
      ];
      const [first] = failed;
      if (first !== undefined)
        return yield* Effect.fail(
          leftoverFailure(
            record.path,
            failed.map(({ left }) => left),
            first.cause,
          ),
        );
    }),
  );

// A build folder can also come from an interrupted create. Only the registration
// that reviewed this exact checkout can authorize moving it back.
const removalMarker = ({ path, head, branch }: GitWorktree, files: readonly string[]) =>
  markerPrefix +
  new Bun.CryptoHasher("sha256").update(JSON.stringify([path, head, branch, files])).digest("hex");

const runRemove = Effect.fnUntraced(function* (
  host: InertGitHost,
  input: RemoveWorktree & { readonly reviewed: WorktreeIncarnation },
) {
  const record = yield* withRemovalFailures(input.target.path, findRemovable(host, input));
  if (record.force) {
    yield* Effect.uninterruptible(removeForced(input.target, input.reviewed, record));
    return;
  }
  yield* verifyWorktreeIncarnationAt(input.target, input.reviewed, record.gitDir);
  const before = yield* snapshotRemoval(record.path, record.gitDir, record.path);
  yield* withRemovalFailures(input.target.path, inspectRemovable(host, input, record));
  const hidden = removalFolderFor(record.path, record.records, record.commonDir);
  const build = hiddenFolderFor(record.path, record.records, record.commonDir);
  const hiddenName = basename(hidden);
  const buildName = basename(build);
  const pathName = basename(record.path);
  yield* Effect.uninterruptibleMask((restore) =>
    Effect.scoped(
      Effect.gen(function* () {
        const checkoutParent = yield* acquireDirectory(dirname(record.path));
        const foldersParent = samePath(dirname(hidden), checkoutParent.path)
          ? checkoutParent
          : yield* acquireDirectory(dirname(hidden));
        const worktrees = yield* acquireDirectory(join(record.commonDir, "worktrees"));
        const recordId = basename(record.gitDir);
        const recordDir = yield* acquireOwned(worktrees.openDirectory(recordId));
        if ((yield* foldersParent.stat(hiddenName)) !== undefined)
          return yield* Effect.fail(keptFiles(record.path, hidden));
        yield* clearBuildFolder(record.path, foldersParent, buildName, build, record.gitDir);
        const moved = yield* checkoutParent
          .move(pathName, foldersParent, hiddenName)
          .pipe(
            Effect.catchTag("GitRepositoryError", (error) =>
              Effect.fail(moveAsideFailure(record.path, undefined, error)),
            ),
          );
        if (moved !== "moved")
          return yield* Effect.fail(
            moveAsideFailure(
              record.path,
              moved === "cross-device"
                ? "The removal folder is on another file system."
                : "Windows could not move the checkout because another program has its files open.",
            ),
          );
        let location = hiddenName;
        const putBack = Effect.gen(function* () {
          const original = yield* checkoutParent.stat(pathName).pipe(Effect.result);
          if (original._tag === "Failure" || original.success !== undefined) return false;
          const restored = yield* foldersParent.move(location, checkoutParent, pathName).pipe(Effect.result);
          return restored._tag === "Success" && restored.success === "moved";
        });
        const pre = yield* Effect.exit(
          Effect.gen(function* () {
            const marker = removalMarker(input.target, input.reviewed.files);
            const existing = yield* recordDir.stat(marker);
            if (existing === undefined) yield* recordDir.writeFile(marker, "", 0o600);
            else if (!existing.isFile()) return yield* changedWorktree(record.path);
            yield* restore(
              Effect.gen(function* () {
                const snapshot = yield* snapshotRemoval(hidden, record.gitDir, record.path);
                if (snapshot.tree !== before.tree || snapshot.meta !== before.meta)
                  return yield* worktreeFilesDirty(record.path);
              }),
            );
            const movedBuild = yield* foldersParent.move(hiddenName, foldersParent, buildName);
            if (movedBuild !== "moved")
              return yield* Effect.fail(
                buildFolderProblem(record.path, build, "Could not move the checkout to its build folder at"),
              );
            location = buildName;
            yield* recordDir.unlink("gitdir");
          }),
        );
        if (Exit.isFailure(pre)) {
          const back = yield* putBack;
          if (!back) return yield* Effect.fail(keptFiles(record.path, join(dirname(hidden), location)));
          return yield* Effect.failCause(pre.cause);
        }
        yield* recordDir.close;
        const rest = yield* worktrees.remove(recordId).pipe(Effect.result);
        if (rest._tag === "Failure")
          return yield* Effect.fail(
            leftoverFailure(record.path, [recordAt(record.gitDir), folderAt(build)], rest.failure),
          );
        const folder = yield* foldersParent.remove(buildName).pipe(Effect.result);
        if (folder._tag === "Failure")
          return yield* Effect.fail(leftoverFailure(record.path, [folderAt(build)], folder.failure));
      }),
    ),
  );
});

const matchesBuild = Effect.fnUntraced(function* (tree: GitWorktree, commonDir: string, build: string) {
  if (tree.main || tree.locked || !tree.prunable) return false;
  const canonical = (path: string) =>
    gitFs(async () => samePath(await realpath(path), path), "Could not verify the worktree path.");
  if (!(yield* canonical(build))) return false;
  const pointer = yield* readSmallText(join(build, ".git"));
  const prefix = "gitdir: ";
  if (!pointer?.startsWith(prefix)) return false;
  const admin = resolve(tree.path, pointer.slice(prefix.length));
  if (!samePath(dirname(admin), join(commonDir, "worktrees")) || !(yield* canonical(admin))) return false;
  const backlink = yield* readSmallText(join(admin, "gitdir"));
  if (!backlink || !samePath(resolve(admin, backlink), join(tree.path, ".git"))) return false;
  // The marker includes the admin path from Git's --absolute-git-dir. On Windows
  // resolve() uses backslashes, while Git spells the same path with slashes.
  const files = yield* incarnationFiles({ ...tree, path: build }, admin.replaceAll(sep, "/"));
  if (!files) return false;
  const marker = join(admin, removalMarker(tree, files));
  const proof = yield* gitFs(() => optionalStat(marker), "Could not check the worktree removal record.");
  return proof?.isFile() === true;
});

const folderStat = (folder: string) =>
  gitFs(() => optionalStat(folder), "Could not inspect the worktree's hidden folder.");

const locateRemovalFolder = Effect.fnUntraced(function* (
  tree: GitWorktree,
  paths: readonly string[],
  commonDir: string,
) {
  const hidden = removalFolderFor(tree.path, paths, commonDir);
  const build = hiddenFolderFor(tree.path, paths, commonDir);
  const staged = yield* folderStat(build);
  if (staged === undefined) return hidden;
  if (
    !staged.isDirectory() ||
    paths.filter((path) => samePath(path, tree.path)).length !== 1 ||
    (yield* folderStat(hidden)) !== undefined ||
    !(yield* matchesBuild(tree, commonDir, build))
  )
    return yield* uncertainCheckout(tree.path, build);
  return build;
});

export const worktreeRemovalFolder = (tree: GitWorktree, paths: readonly string[], commonDir: string) =>
  withRemovalFailures(tree.path, locateRemovalFolder(tree, paths, commonDir));

const restoreRemovalFolder = Effect.fnUntraced(function* (
  hidden: string,
  path: string,
  records: readonly GitWorktree[],
) {
  const hiddenName = basename(hidden);
  const pathName = basename(path);
  const listed = records.some((record) => samePath(record.path, path));
  const present = yield* gitFs(
    () => optionalStat(hidden),
    "Could not inspect the checkout's removal folder.",
  );
  if (present === undefined) return false;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const foldersParent = yield* acquireDirectory(dirname(hidden));
      if ((yield* foldersParent.stat(hiddenName)) === undefined) return false;
      const checkoutParent = samePath(dirname(hidden), dirname(path))
        ? foldersParent
        : yield* acquireDirectory(dirname(path));
      if (listed && (yield* checkoutParent.stat(pathName)) === undefined) {
        const moved = yield* foldersParent.move(hiddenName, checkoutParent, pathName);
        if (moved === "moved") return true;
      }
      return yield* Effect.fail(keptFiles(path, hidden));
    }),
  );
});

const recoverWorktreeRemovalInternal = Effect.fnUntraced(function* (
  host: InertGitHost,
  input: { readonly root: string; readonly path: string },
) {
  const { commonDir, records } = yield* worktreeRepositoryWith(host.runner, input.root);
  const paths = records.map((record) => record.path);
  const hidden = removalFolderFor(input.path, paths, commonDir);
  const target = records.find((record) => samePath(record.path, input.path));
  if (!target?.prunable) return yield* restoreRemovalFolder(hidden, input.path, records);
  const folder = yield* locateRemovalFolder(target, paths, commonDir);
  const moved = yield* restoreRemovalFolder(folder, input.path, records);
  if (moved && folder !== hidden && !(yield* matchesBuild(target, commonDir, input.path)))
    return yield* uncertainCheckout(input.path, input.path);
  return moved;
});

export const recoverWorktreeRemoval = (
  host: InertGitHost,
  input: { readonly root: string; readonly path: string },
) => withRemovalFailures(input.path, recoverWorktreeRemovalInternal(host, input));

export const gitRemoveWorktree = Effect.fnUntraced(function* (
  host: InertGitHost,
  input: RemoveWorktree & { readonly reviewed: WorktreeIncarnation },
) {
  yield* withRemovalFailures(input.target.path, runRemove(host, input));
});
