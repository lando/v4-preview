import { basename, dirname, join, resolve, sep } from "node:path";
import { mapFailures } from "@lando/sdk/command-result";
import { Effect, Exit } from "effect";
import { completeCommit } from "./commits.ts";
import { openWorktreeView } from "./git-view.ts";
import { incompleteSource } from "./incomplete-history.ts";
import { type InertGitHost, gitFs, gitOutput, optionalStat } from "./inert-git.ts";
import {
  type OwnedDirectory,
  directoryIdentityOf,
  openOwnedDirectory,
  sameDirectoryIdentity,
} from "./owned-directory.ts";
import { hiddenFolderFor } from "./placement.ts";
import {
  type PrivateBuild,
  openPrivateBuild,
  placePrivateBuild,
  rollbackPrivateBuild,
} from "./private-build.ts";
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

const destinationFailure = (path: string, error: GitRepositoryError, remediation?: string) =>
  invalidDestination(path, error.message, remediation);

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
      const destinationName = basename(path);
      const handles: OwnedDirectory[] = [];
      const createdParents: { readonly parent: OwnedDirectory; readonly name: string }[] = [];
      let destinationParent: OwnedDirectory | undefined;
      let build: PrivateBuild | undefined;
      let moved = false;
      let publicationAttempted = false;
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
            if (!publicationAttempted) yield* removeWorktreeAdmin(createdAdmin).pipe(Effect.ignore);
            yield* createdAdmin.close;
          }
          if (publicationAttempted) return;
          if (moved && build !== undefined) yield* build.directory.close;
          if (build !== undefined && destinationParent !== undefined)
            yield* rollbackPrivateBuild({ build, destinationParent, destinationName, moved }).pipe(
              Effect.ignore,
            );
          if (removedDestination !== undefined) yield* recreateEmpty(removedDestination);
          for (const directory of [...createdParents].reverse())
            yield* directory.parent.removeEmpty(directory.name).pipe(Effect.ignore);
          if (createdBranch !== undefined) yield* createdBranch.deleteIfCommit.pipe(Effect.ignore);
        }),
      );

      return yield* Effect.gen(function* () {
        const opened = yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const parent = yield* openDestinationParent(path, handles, createdParents);
            destinationParent = parent;
            const privateBuild = yield* openPrivateBuild({
              destinationParent: parent,
              hidden,
              session: repo.directory,
              handles,
              mode: 0o777,
              errors: {
                destinationFailure: (error) => destinationFailure(path, error, outsideProjectAdvice),
                buildFolderNotDirectory: () =>
                  invalidDestination(
                    path,
                    "The worktree's build folder is not its own real directory.",
                    outsideProjectAdvice,
                  ),
              },
            });
            build = privateBuild;
            return { destinationParent: parent, build: privateBuild };
          }),
        );
        const { destinationParent: parent, build: active } = opened;
        const { directory: buildDirectory, beside } = active;

        const view = yield* openWorktreeView(host, repo, { head, workTree: active.path });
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
            removedDestination = yield* prepareDestination(path, parent, destinationName);
            yield* placePrivateBuild({
              build: active,
              retainHandle: true,
              destinationParent: parent,
              destinationName,
              ...(removedDestination === undefined ? {} : { mode: removedDestination.mode }),
              onMoved: () => {
                moved = true;
              },
              errors: {
                movedFolderChanged: () =>
                  worktreeProblem(path, {
                    reason: "changed",
                    message: "The selected path is not the same linked Git worktree.",
                    remediation: "List worktrees again and inspect the selected checkout before retrying.",
                  }),
                destinationExists: () =>
                  invalidDestination(path, "The worktree destination is no longer empty."),
                crossDevice: () =>
                  invalidDestination(
                    path,
                    "The worktree destination is on a different file system from its build folder.",
                    outsideProjectAdvice,
                  ),
                filesOpen: () =>
                  repositoryError(
                    "git-failed",
                    "Windows could not move the worktree into place because another program has its files open.",
                    [hidden],
                  ),
              },
            });
          }),
        );
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            // Placement through a pinned parent can succeed after its name was redirected.
            if (!(yield* parent.isCurrent))
              return yield* worktreeProblem(path, {
                reason: "changed",
                message: "The worktree destination parent changed before registration.",
                remediation: "Check the destination parent and retry from the original checkout.",
              });
            // An exclusive write can fail after creating the backlink or encounter another writer.
            // Neither a failed write nor a later absence proves rollback is safe.
            publicationAttempted = true;
            yield* publishWorktreeGitdir(admin, path).pipe(
              mapFailures(() =>
                worktreeProblem(path, {
                  reason: "changed",
                  message: "Lando could not confirm that Git registered the new worktree.",
                  remediation:
                    "Keep the checkout and branch. Check the .git file and run `git worktree list --porcelain` before retrying. The registration may be incomplete or locked.",
                }),
              ),
            );
          }),
        );

        const checkout = worktreeGit(host.runner, path);
        const changed = worktreeProblem(path, {
          reason: "changed",
          message: "Lando could not verify the original checkout and Git registration after publication.",
          remediation:
            "Keep both folders. Check the registration and initializing lock with `git worktree list --porcelain` and `lando worktree:list` before retrying.",
        });
        const registered = linkedWorktreeGitDir(path, commonDir, checkout).pipe(
          Effect.map((actual) => actual !== undefined && samePath(actual, admin.path)),
          Effect.catch(() => Effect.succeed(false)),
        );
        if (!(yield* registered)) return yield* changed;
        const actualHead = yield* checkout
          .run(["rev-parse", "--verify", "HEAD^{commit}"])
          .pipe(mapFailures(() => changed));
        const actualBranch = yield* checkout
          .run(["symbolic-ref", "--quiet", "HEAD"])
          .pipe(mapFailures(() => changed));
        if (
          actualHead.exitCode !== 0 ||
          removeNewline(actualHead.stdout) !== head ||
          actualBranch.exitCode !== 0 ||
          removeNewline(actualBranch.stdout) !== `refs/heads/${branch}` ||
          !(yield* registered) ||
          !(yield* admin.isCurrent) ||
          !(yield* parent.isCurrent)
        )
          return yield* changed;
        const placed = yield* parent.stat(destinationName).pipe(mapFailures(() => changed));
        if (
          !placed?.isDirectory() ||
          !sameDirectoryIdentity(directoryIdentityOf(placed), buildDirectory.identity)
        )
          return yield* changed;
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
