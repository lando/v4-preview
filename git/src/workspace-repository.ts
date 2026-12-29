import { mkdir, readFile, readlink, realpath, rename, writeFile } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { mapFailures } from "@lando/sdk/command-result";
import { isErrnoCode } from "@lando/sdk/errno";
import { Effect } from "effect";
import { copyRegular, personalSettings } from "./git-view.ts";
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
import { isLiteralGitRef } from "./ref.ts";
import { worktreeSelectors } from "./repository-config.ts";
import { GitRepositoryError, repositoryError } from "./repository-error.ts";
import { removeGitFolder } from "./staging.ts";
import { readRemotes, seedRefs, workspaceConfig } from "./workspace-seed.ts";
import {
  type GitWorktreePin,
  type PinnedGit,
  openGitWorktree,
  pinnedGit,
  recheckGitWorktreePin,
  resolveCommit,
} from "./worktree-pin.ts";

type WorkspaceLocation = {
  readonly path: string;
  /** Names one creation. The caller records it first, so a later process can tell what this one finished. */
  readonly token: string;
};

const tokenFile = "lando-workspace";
const unfinishedFolder = ({ path, token }: WorkspaceLocation) =>
  join(dirname(path), `.lando-${new Bun.CryptoHasher("sha256").update(token).digest("hex").slice(0, 12)}`);

/** Cancelling stops the wait, not the write, so a cleanup would race an interrupted one. */
const writeGit = (...args: Parameters<typeof gitFs>) => Effect.uninterruptible(gitFs(...args));

const gitPath = (path: string) => path.split(sep).join("/");

const contains = (folder: string, path: string) => {
  const inside = relative(folder, path);
  return !(inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside));
};

const resolveDestination = Effect.fnUntraced(function* ({ pin, config }: PinnedGit, path: string) {
  const input = resolve(path);
  const target = join(
    yield* gitFs(() => realpath(dirname(input)), "The workspace's parent folder is unavailable."),
    basename(input),
  );
  const { root, commonDir } = pin;
  const hasMainCheckout = basename(commonDir) === ".git" && config.get("core.bare") !== "true";
  // Containers of an app can write everything in its checkout.
  if (
    [root, commonDir, ...(hasMainCheckout ? [dirname(commonDir)] : [])].some((dir) => contains(dir, target))
  )
    return yield* repositoryError("path-conflict", "The workspace folder is inside the project it copies.", [
      target,
    ]);
  if (yield* gitFs(() => optionalStat(target), "Could not check the workspace folder."))
    return yield* repositoryError("path-conflict", "The workspace folder already exists.", [target]);
  return target;
});

const incompleteSource = (repo: PinnedGit, cause: GitRepositoryError) => {
  const partial = [...repo.config].some(
    ([key, value]) => /^remote\..+\.promisor$/su.test(key) && value !== "false",
  );
  return partial && cause.reason === "incomplete-history"
    ? new GitRepositoryError({
        reason: "incomplete-history",
        message: "The project is a partial clone, so it does not hold every file of its history.",
        remediation:
          "Run `git fetch --refetch --no-filter` in the project (Git 2.36 or later), or clone it again without a filter. Then retry.",
      })
    : cause;
};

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

/** Windows refuses to move a folder while another program, such as a virus scanner, has a file in it open. */
const heldOpenDelaysMs = [50, 100, 200, 400, 800, 1600, 3200];

const publish = Effect.fnUntraced(function* (folder: string, target: string) {
  const move = gitFs(async () => {
    // A rename would replace an empty folder.
    if ((await optionalStat(target)) !== undefined)
      throw repositoryError("path-conflict", "The workspace folder already exists.", [target]);
    try {
      await rename(folder, target);
      return true;
    } catch (cause) {
      if (
        ["EPERM", "EBUSY", "EACCES"].some((code) => process.platform === "win32" && isErrnoCode(cause, code))
      )
        return false;
      throw cause;
    }
  }, "Could not move the finished workspace into place.");
  for (const delay of heldOpenDelaysMs) {
    if (yield* move) return;
    yield* Effect.sleep(delay);
  }
  if (!(yield* move))
    return yield* repositoryError(
      "git-failed",
      "Windows could not move the workspace into place because another program has its files open.",
      [folder],
    );
});

/**
 * Create a workspace: an ordinary Git repository with its own history, config and files. Nothing links it to
 * the project afterwards, so its containers cannot reach the project's repository, and moving or deleting
 * the project does not break it.
 *
 * It is built in a hidden folder beside `path` and appears at `path` in one step, complete or not at all.
 */
export const createWorkspaceRepository = (
  options: WorkspaceLocation & {
    readonly host: InertGitHost;
    readonly source: GitWorktreePin;
    readonly branch: string;
    readonly commit: string;
    /** The `objects` of a quarantined bundle, when the project itself does not hold the commit. */
    readonly received?: string;
  },
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { host, branch, commit, token } = options;
      if (!isLiteralGitRef(branch) || branch.startsWith("refs/") || branch === "HEAD")
        return yield* repositoryError("ref-conflict", "Choose a valid branch name.");
      const repo = yield* pinnedGit(host, options.source);
      const path = yield* resolveDestination(repo, options.path);
      if ((yield* gitOutput(repo.refs, ["rev-parse", "--is-shallow-repository"])).trim() !== "false")
        return yield* new GitRepositoryError({
          reason: "incomplete-history",
          message: "The project is a shallow clone, so it does not hold its whole history.",
          remediation: "Run `git fetch --unshallow` in the project, then retry.",
        });
      const folder = unfinishedFolder({ path, token });
      const gitDir = join(folder, ".git");
      const selectors = {
        GIT_DIR: gitDir,
        GIT_WORK_TREE: folder,
        ...(yield* personalSettings(host, repo, join(repo.directory, "personal"))),
      };
      const fresh = repo.git(selectors);
      const received = options.received === undefined ? [] : [JSON.stringify(gitPath(options.received))];
      const borrowed = (...objects: readonly string[]) => ({
        GIT_ALTERNATE_OBJECT_DIRECTORIES: objects.join(delimiter),
      });
      const source = repo.git({ ...worktreeSelectors(repo.pin), ...borrowed(...received) });
      const packer = repo.git({
        ...selectors,
        ...borrowed(alternateObjects(repo.pin.commonDir), ...received),
      });
      const remotes = yield* readRemotes(repo);
      const discard = gitFs(() => removeGitFolder(folder), "Could not remove an unfinished workspace.");
      yield* discard;
      yield* Effect.gen(function* () {
        yield* writeGit(() => mkdir(folder, { mode: 0o755 }), "Could not create the workspace folder.");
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
        // Only the new repository's own objects are in reach here.
        yield* gitOutput(fresh, ["read-tree", "--reset", "-u", commit]);
        const lost = yield* lostFiles(fresh, folder, join(repo.directory, "rewritten"));
        if (lost.length !== 0)
          return yield* repositoryError(
            "disk-unsupported",
            "The disk cannot hold these files the way Git recorded them.",
            lost.map(displayGitPath),
          );
        yield* Effect.uninterruptible(publish(folder, path));
      }).pipe(
        Effect.onError(() =>
          discard.pipe(
            Effect.catch(() => Effect.logWarning("Could not remove an unfinished workspace.", { folder })),
          ),
        ),
      );
      return (yield* openGitWorktree(host, path)).pin;
    }),
  );

/** What is at a workspace's path: the workspace this token created, nothing, or something else. */
export const findWorkspaceRepository = (host: InertGitHost, { path, token }: WorkspaceLocation) =>
  Effect.scoped(
    Effect.gen(function* () {
      if ((yield* gitFs(() => optionalStat(path), "Could not check the workspace folder.")) === undefined)
        return { state: "absent" } as const;
      const proof = join(path, ".git", tokenFile);
      const recorded = yield* gitFs(async () => {
        const info = await optionalStat(proof);
        return info?.isFile() === true && info.size <= 1024n ? await readFile(proof, "utf8") : undefined;
      }, "Could not check who created the workspace folder.");
      if (recorded !== `${token}\n`) return { state: "foreign" } as const;
      return { state: "created", pin: (yield* openGitWorktree(host, path)).pin } as const;
    }),
  );

/** Remove what an interrupted creation left beside `path`. A finished workspace is never touched. */
export const discardUnfinishedWorkspace = (location: WorkspaceLocation) =>
  gitFs(() => removeGitFolder(unfinishedFolder(location)), "Could not remove an unfinished workspace.");
