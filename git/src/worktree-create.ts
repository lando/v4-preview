import type { BigIntStats } from "node:fs";
import { realpath } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { mapFailures } from "@lando/sdk/command-result";
import { Effect, Exit } from "effect";
import { completeCommit } from "./commits.ts";
import { openWorktreeView } from "./git-view.ts";
import { incompleteSource } from "./incomplete-history.ts";
import { type InertGitHost, gitFs, gitOutput, optionalStat } from "./inert-git.ts";
import {
  type DirectoryIdentity,
  type OwnedDirectory,
  directoryIdentityOf,
  openOwnedDirectory,
  sameDirectoryIdentity,
} from "./owned-directory.ts";
import { hiddenFolderFor } from "./placement.ts";
import { createWorktreeBranch } from "./ref-mutation.ts";
import { GitRepositoryError, repositoryError } from "./repository-error.ts";
import { requireBranchAvailable, resolveWorktreeBranch } from "./worktree-branch.ts";
import { requireWorktreeDestination } from "./worktree-destination.ts";
import { inspectCheckoutFilters } from "./worktree-filters.ts";
import { openGitWorktree } from "./worktree-pin.ts";
import {
  claimWorktreeAdmin,
  publishWorktreeGitdir,
  removeWorktreeAdmin,
  unlockWorktreeAdmin,
  writeWorktreeAdmin,
} from "./worktree-registration.ts";
import {
  type GitWorktree,
  linkedWorktreeGitDir,
  removeNewline,
  samePath,
  worktreeGit,
  worktreeGitFailure,
  worktreeProblem,
  worktreeRepositoryWith,
} from "./worktree-repository.ts";

type CheckoutEntry = "file" | "directory";
export type WorktreePreflight<E> = {
  readonly paths: readonly string[];
  readonly check: (tracked: ReadonlyMap<string, CheckoutEntry>) => E | undefined;
};

const adoptionAdvice =
  "Add the worktree with `git worktree add` yourself, then run `lando worktree:create <name> --adopt --path <dir>`.";

const creationPinError = (error: GitRepositoryError) => {
  if (error.reason !== "git-redirected" && error.reason !== "unsupported-layout") return error;
  const remediation =
    error.reason === "git-redirected" ? adoptionAdvice : `${error.remediation} ${adoptionAdvice}`;
  return new GitRepositoryError({
    reason: error.reason,
    message: error.message,
    remediation,
    ...(error.paths === undefined ? {} : { paths: error.paths }),
  });
};

const outsideProjectAdvice = "Choose a worktree path outside the project.";
const sameFolder = (info: BigIntStats | undefined, identity: DirectoryIdentity) =>
  info !== undefined && sameDirectoryIdentity(directoryIdentityOf(info), identity);

const invalidDestination = (path: string, message: string, remediation?: string) =>
  worktreeProblem(path, {
    reason: "invalid-destination",
    message,
    remediation: remediation ?? "Choose a new or empty directory outside Git administration directories.",
  });

const requirePinnedRepository = Effect.fnUntraced(function* (
  path: string,
  pinnedCommonDir: string,
  listed: { readonly commonDir: string },
) {
  if (samePath(pinnedCommonDir, listed.commonDir)) return;
  return yield* worktreeProblem(path, {
    reason: "changed",
    message: "The repository changed while the worktree was being created.",
    remediation: "Stop other programs that change the repository, then retry.",
  });
});

const destinationFailure = (path: string, error: unknown, remediation?: string) =>
  error instanceof GitRepositoryError ? invalidDestination(path, error.message, remediation) : error;

// Open the nearest existing parent safely, then create the missing chain through its handles.
const openDestinationParent = Effect.fnUntraced(function* (
  path: string,
  handles: OwnedDirectory[],
  created: { readonly parent: OwnedDirectory; readonly name: string }[],
) {
  const missing: string[] = [];
  let current = dirname(path);
  while (true) {
    const info = yield* gitFs(() => optionalStat(current), "Could not inspect the worktree destination.");
    if (info !== undefined) {
      if (!info.isDirectory() || info.isSymbolicLink())
        return yield* invalidDestination(
          path,
          "The worktree destination is nonempty, not a directory, or uses a symlink.",
        );
      break;
    }
    missing.push(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  let parent = yield* openOwnedDirectory(current);
  handles.push(parent);
  for (const directory of missing.reverse()) {
    const name = basename(directory);
    const made = yield* parent
      .createDirectory(name, 0o755)
      .pipe(Effect.catch((error) => Effect.fail(destinationFailure(path, error))));
    if (made === undefined) {
      // Another process created the same missing folder; open it without claiming it.
      parent = yield* parent
        .openDirectory(name)
        .pipe(Effect.catch((error) => Effect.fail(destinationFailure(path, error))));
    } else {
      created.push({ parent, name });
      parent = made;
    }
    handles.push(parent);
  }
  return parent;
});

const prepareDestination = Effect.fnUntraced(function* (path: string, parent: OwnedDirectory, name: string) {
  const info = yield* parent
    .stat(name)
    .pipe(Effect.catch((error) => Effect.fail(destinationFailure(path, error))));
  if (info === undefined) return undefined;
  if (!info.isDirectory() || info.isSymbolicLink())
    return yield* invalidDestination(
      path,
      "The worktree destination is nonempty, not a directory, or uses a symlink.",
    );
  const emptied = yield* parent
    .removeEmpty(name)
    .pipe(Effect.catch((error) => Effect.fail(destinationFailure(path, error))));
  if (emptied === "not-empty")
    return yield* invalidDestination(path, "The worktree destination is no longer empty.");
  return emptied === "removed" ? { parent, name, mode: Number(info.mode & 0o7777n) || 0o755 } : undefined;
});

const recreateEmpty = (destination: {
  readonly parent: OwnedDirectory;
  readonly name: string;
  readonly mode: number;
}) =>
  Effect.gen(function* () {
    const info = yield* destination.parent.stat(destination.name);
    if (info !== undefined) return;
    const made = yield* destination.parent.makeDirectory(destination.name, destination.mode);
    yield* made.setMode(destination.mode).pipe(Effect.ignore);
    yield* made.close;
  }).pipe(Effect.ignore);

export const gitAddWorktree = Effect.fnUntraced(function* <E = never>(
  host: InertGitHost,
  input: {
    readonly root: string;
    readonly path: string;
    readonly branch: string;
    readonly fromRef?: string;
    readonly preflight?: WorktreePreflight<E>;
  },
) {
  const { root, path, branch, fromRef, preflight } = input;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const repository = yield* worktreeRepositoryWith(host.runner, root);
      const repo = yield* openGitWorktree(host, root).pipe(mapFailures(creationPinError));
      const commonDir = repo.pin.commonDir;
      yield* requirePinnedRepository(path, commonDir, repository);
      const { head, branchExists } = yield* resolveWorktreeBranch(repo, repository, path, branch, fromRef);
      if (preflight !== undefined) {
        const files = yield* gitOutput(repo.refs, [
          "ls-tree",
          "--full-tree",
          "-z",
          head,
          "--",
          ...preflight.paths,
        ]);
        const tracked = new Map<string, CheckoutEntry>();
        for (const entry of files.split("\0")) {
          if (entry === "") continue;
          const tab = entry.indexOf("\t");
          tracked.set(entry.slice(tab + 1), entry.slice(0, tab).includes(" blob ") ? "file" : "directory");
        }
        const problem = preflight.check(tracked);
        if (problem !== undefined) return yield* Effect.fail(problem);
      }
      yield* requireWorktreeDestination(path, repository);

      const hidden = hiddenFolderFor(
        path,
        repository.records.map((record) => record.path),
        commonDir,
      );
      let buildName = basename(hidden);
      const destinationName = basename(path);
      const handles: OwnedDirectory[] = [];
      const createdParents: { readonly parent: OwnedDirectory; readonly name: string }[] = [];
      let cleanupDestinationParent: OwnedDirectory | undefined;
      let cleanupFoldersParent: OwnedDirectory | undefined;
      let moved = false;
      let builtIdentity: DirectoryIdentity | undefined;
      let removedDestination:
        | { readonly parent: OwnedDirectory; readonly name: string; readonly mode: number }
        | undefined;
      let createdBranch: Effect.Success<ReturnType<typeof createWorktreeBranch>> | undefined;
      let createdAdmin: OwnedDirectory | undefined;

      yield* Effect.addFinalizer(() =>
        Effect.forEach(handles, (directory) => directory.close, { discard: true }).pipe(Effect.ignore),
      );

      const cleanup = Effect.uninterruptible(
        Effect.gen(function* () {
          if (createdAdmin !== undefined) {
            yield* removeWorktreeAdmin(createdAdmin).pipe(Effect.ignore);
            yield* createdAdmin.close;
          }
          if (moved && cleanupDestinationParent !== undefined && builtIdentity !== undefined) {
            const info = yield* cleanupDestinationParent.stat(destinationName).pipe(Effect.result);
            if (
              info._tag === "Success" &&
              info.success !== undefined &&
              sameDirectoryIdentity(directoryIdentityOf(info.success), builtIdentity)
            )
              yield* cleanupDestinationParent.remove(destinationName).pipe(Effect.ignore);
          } else if (cleanupFoldersParent !== undefined && builtIdentity !== undefined) {
            const info = yield* cleanupFoldersParent.stat(buildName).pipe(Effect.result);
            if (info._tag === "Success" && sameFolder(info.success, builtIdentity))
              yield* cleanupFoldersParent.remove(buildName).pipe(Effect.ignore);
          }
          if (removedDestination !== undefined) yield* recreateEmpty(removedDestination);
          for (const directory of [...createdParents].reverse())
            yield* directory.parent.removeEmpty(directory.name).pipe(Effect.ignore);
          if (createdBranch !== undefined) yield* createdBranch.deleteIfCommit.pipe(Effect.ignore);
        }),
      );

      return yield* Effect.gen(function* () {
        const { destinationParent, buildParent, buildDirectory, beside } = yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const destinationParent = yield* openDestinationParent(path, handles, createdParents);
            cleanupDestinationParent = destinationParent;
            const fail = (e: unknown) => Effect.fail(destinationFailure(path, e, outsideProjectAdvice));
            const buildParentPath = dirname(hidden);
            const foldersParent = samePath(buildParentPath, destinationParent.path)
              ? destinationParent
              : yield* openOwnedDirectory(buildParentPath);
            if (foldersParent !== destinationParent) handles.push(foldersParent);
            cleanupFoldersParent = foldersParent;
            const existing = yield* foldersParent.stat(buildName).pipe(Effect.catch(fail));
            if (existing !== undefined) {
              if (!existing.isDirectory() || existing.isSymbolicLink())
                return yield* invalidDestination(
                  path,
                  "The worktree's build folder is not its own real directory.",
                  outsideProjectAdvice,
                );
              yield* foldersParent.remove(buildName).pipe(Effect.catch(fail));
            }
            let buildParent = foldersParent;
            if (process.platform !== "win32") {
              const session = yield* openOwnedDirectory(
                yield* gitFs(() => realpath(repo.directory), "Could not open the private build folder."),
              );
              handles.push(session);
              handles.push(yield* session.makeDirectory("probe", 0o777));
              const tried = yield* session.move("probe", foldersParent, buildName).pipe(Effect.catch(fail));
              if (tried === "moved") {
                yield* foldersParent.removeEmpty(buildName).pipe(Effect.catch(fail));
                const mirror = yield* session.makeDirectory("access", 0o777);
                handles.push(mirror);
                if (yield* mirror.inheritAccess(destinationParent))
                  [buildParent, buildName] = [mirror, "checkout"];
              }
            }
            const beside = buildParent === foldersParent;
            const made = buildParent.makeDirectory(buildName, 0o777);
            const buildDirectory = yield* beside ? made.pipe(Effect.catch(fail)) : made;
            handles.push(buildDirectory);
            builtIdentity = buildDirectory.identity;
            cleanupFoldersParent = buildParent;
            return { destinationParent, buildParent, buildDirectory, beside };
          }),
        );

        const buildPath = join(buildParent.path, buildName);
        const view = yield* openWorktreeView(host, repo, { head, workTree: buildPath });
        yield* gitOutput(view.git, ["read-tree", "-m", "-u", head]).pipe(
          Effect.catchTag("GitRepositoryError", (failure) =>
            Effect.gen(function* () {
              if (yield* completeCommit(repo.refs, head)) return yield* Effect.fail(failure);
              const cause = repositoryError("incomplete-history", failure.message);
              return yield* Effect.fail(incompleteSource(repo, cause));
            }),
          ),
        );
        const checkoutFilters = yield* inspectCheckoutFilters(view.git, repo.config);

        if (!branchExists)
          createdBranch = yield* createWorktreeBranch(repo, {
            branch,
            commit: head,
            message: `branch: Created from ${fromRef ?? "HEAD"}`,
          });

        const current = yield* worktreeRepositoryWith(host.runner, root);
        yield* requirePinnedRepository(path, commonDir, current);
        yield* requireBranchAvailable(commonDir, current.records, path, branch);
        const admin = yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const claimed = yield* claimWorktreeAdmin(commonDir, path);
            createdAdmin = claimed;
            return claimed;
          }),
        );
        yield* writeWorktreeAdmin(repo, {
          admin,
          branch,
          indexSource: join(view.dir, "index"),
        });
        yield* buildDirectory.writeFile(".git", `gitdir: ${admin.path.replaceAll(sep, "/")}\n`, 0o666);

        // Git writes into a folder beside the destination by path, so files can land elsewhere when it is swapped.
        if (beside && (yield* gitOutput(view.git, ["ls-files", "--deleted", "-z"])) !== "")
          return yield* worktreeProblem(path, {
            reason: "changed",
            message: "Files are missing from the new worktree because its build folder changed.",
            remediation: "Check that no other program changes the destination's parent folder, then retry.",
          });

        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            removedDestination = yield* prepareDestination(path, destinationParent, destinationName);
            const buildInfo = yield* buildParent.stat(buildName);
            if (!sameFolder(buildInfo, buildDirectory.identity))
              return yield* worktreeProblem(path, {
                reason: "changed",
                message: "The selected path is not the same linked Git worktree.",
                remediation: "List worktrees again and inspect the selected checkout before retrying.",
              });
            if ((yield* destinationParent.stat(destinationName)) !== undefined)
              return yield* invalidDestination(path, "The worktree destination is no longer empty.");
            const result = yield* buildParent.move(buildName, destinationParent, destinationName);
            if (result === "cross-device")
              return yield* invalidDestination(
                path,
                "The worktree destination is on a different file system from its build folder.",
                outsideProjectAdvice,
              );
            if (result === "files-open")
              return yield* repositoryError(
                "git-failed",
                "Windows could not move the worktree into place because another program has its files open.",
                [hidden],
              );
            moved = true;
            const placed = yield* destinationParent.stat(destinationName);
            if (!sameFolder(placed, buildDirectory.identity))
              return yield* worktreeProblem(path, {
                reason: "changed",
                message: "The selected path is not the same linked Git worktree.",
                remediation: "List worktrees again and inspect the selected checkout before retrying.",
              });
            if (removedDestination !== undefined) yield* buildDirectory.setMode(removedDestination.mode);
            yield* buildDirectory.close;
          }),
        );
        yield* publishWorktreeGitdir(admin, path);

        const checkout = worktreeGit(host.runner, path);
        const actual = yield* linkedWorktreeGitDir(path, commonDir, checkout).pipe(
          Effect.catch(() => Effect.succeed(undefined)),
        );
        if (actual === undefined)
          return yield* worktreeProblem(path, {
            reason: "changed",
            message: "The selected path is not the same linked Git worktree.",
            remediation: "List worktrees again and inspect the selected checkout before retrying.",
          });
        const actualHead = yield* checkout.run(["rev-parse", "--verify", "HEAD^{commit}"]);
        const actualBranch = yield* checkout.run(["symbolic-ref", "--quiet", "HEAD"]);
        if (
          actualHead.exitCode !== 0 ||
          removeNewline(actualHead.stdout) !== head ||
          actualBranch.exitCode !== 0 ||
          removeNewline(actualBranch.stdout) !== `refs/heads/${branch}`
        )
          return yield* worktreeProblem(path, {
            reason: "changed",
            message: "The selected path is not the same linked Git worktree.",
            remediation: "List worktrees again and inspect the selected checkout before retrying.",
          });
        yield* unlockWorktreeAdmin(admin);
        yield* admin.close;
        return {
          path: resolve(path),
          head,
          branch,
          main: false,
          ...(checkoutFilters === undefined ? {} : { checkoutFilters }),
        } satisfies GitWorktree;
      }).pipe(Effect.onExit((exit) => (Exit.isFailure(exit) ? cleanup : Effect.void)));
    }),
  ).pipe(
    mapFailures((error) =>
      error instanceof GitRepositoryError ? worktreeGitFailure(input.path)(error) : error,
    ),
  );
});
