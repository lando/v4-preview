import { type BigIntStats, realpathSync } from "node:fs";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isErrnoCode } from "@lando/sdk/errno";
import { Effect, Schema } from "effect";
import {
  type Git,
  type InertGitHost,
  gitExitError,
  gitFs,
  oid,
  openInertGit,
  optionalStat,
} from "./inert-git.ts";
import { readLinkedWorktree } from "./linked-worktree.ts";
import { readEffectiveConfig, worktreeSelectors } from "./repository-config.ts";
import { GitRepositoryError, repositoryError } from "./repository-error.ts";

const decimal = Schema.String.check(Schema.isPattern(/^\d+$/u));
const directoryIdentity = Schema.Struct({ inode: decimal, birthtime: decimal });

export const GitWorktreePin = Schema.Struct({
  root: Schema.String,
  gitDir: Schema.String,
  commonDir: Schema.String,
  rootIdentity: directoryIdentity,
  gitDirIdentity: directoryIdentity,
  commonDirIdentity: directoryIdentity,
});
export type GitWorktreePin = typeof GitWorktreePin.Type;
type Location = Pick<GitWorktreePin, "root" | "gitDir" | "commonDir">;

const proofFiles = {
  exists: (path: string) =>
    gitFs(async () => (await optionalStat(path)) !== undefined, "Could not read worktree metadata."),
  stat: (path: string) =>
    gitFs(
      async () => ({ isFile: (await lstat(path)).isFile() }),
      "Could not read worktree metadata.",
      "git-redirected",
    ),
  readText: (path: string) =>
    gitFs(
      async (signal) => {
        if (!(await lstat(path)).isFile())
          throw repositoryError("git-redirected", "A worktree backlink is not a regular file.");
        return readFile(path, { encoding: "utf8", signal });
      },
      "Could not read worktree metadata.",
      "git-redirected",
    ),
};

/**
 * Refuse a repository that reads objects from outside itself. A container can add a link or an alternate
 * that names another repository on this host, and copying history would then hand that repository over.
 */
const requireOwnObjects = (commonDir: string) =>
  gitFs(async () => {
    const objects = join(commonDir, "objects");
    const entries = await readdir(objects, { withFileTypes: true });
    const nested = await Promise.all(
      entries
        .filter((entry) => entry.isDirectory())
        .map(({ name }) =>
          readdir(join(objects, name), { withFileTypes: true }).catch((cause: unknown) => {
            // Git removes an object folder once it is empty.
            if (isErrnoCode(cause, "ENOENT")) return [];
            throw cause;
          }),
        ),
    );
    const link = [...entries, ...nested.flat()].find((entry) => entry.isSymbolicLink());
    if (link !== undefined)
      throw repositoryError("git-redirected", "The repository's Git objects are redirected through a link.", [
        join(link.parentPath, link.name),
      ]);
    const alternates = join(objects, "info", "alternates");
    if ((await optionalStat(alternates)) !== undefined)
      throw new GitRepositoryError({
        reason: "unsupported-layout",
        message: "The repository borrows objects from another repository.",
        remediation: `Run \`git repack -a -d\` in it, delete ${JSON.stringify(alternates)}, then retry.`,
        paths: [alternates],
      });
  }, "Could not verify the repository's Git objects.");

export const pinIdentity = (info: BigIntStats): typeof directoryIdentity.Type => ({
  inode: String(info.ino),
  birthtime: String(info.birthtimeNs > 0n ? info.birthtimeNs : 0n),
});

const pinLocation = Effect.fnUntraced(function* (
  location: Location,
): Effect.fn.Return<GitWorktreePin, ReturnType<typeof repositoryError>> {
  const identity = (path: string) =>
    gitFs(
      async () => {
        const info = await lstat(path, { bigint: true });
        if (!info.isDirectory()) throw repositoryError("git-redirected", "A Git directory was replaced.");
        return pinIdentity(info);
      },
      "A Git directory could not be verified.",
      "git-redirected",
    );
  for (const [dir, file, kind] of [
    [location.commonDir, "objects", "directory"],
    [location.commonDir, "refs", "directory"],
    [location.gitDir, "HEAD", "file"],
    [location.commonDir, "config", "file"],
    [location.gitDir, "config.worktree", "optional-file"],
  ] as const) {
    const info = yield* gitFs(() => optionalStat(join(dir, file)), "Could not verify Git metadata.");
    if (kind === "optional-file" && info === undefined) continue;
    if ((kind === "directory" ? info?.isDirectory() : info?.isFile()) !== true)
      return yield* repositoryError("git-redirected", `Git metadata ${file} has an unexpected layout.`);
  }
  yield* requireOwnObjects(location.commonDir);
  return {
    ...location,
    rootIdentity: yield* identity(location.root),
    gitDirIdentity: yield* identity(location.gitDir),
    commonDirIdentity: yield* identity(location.commonDir),
  };
});

const openPin = Effect.fnUntraced(function* (host: InertGitHost, pin: GitWorktreePin) {
  const session = yield* openInertGit(host);
  const effective = yield* readEffectiveConfig(host, session.directory, pin);
  const refs = session.git(worktreeSelectors(pin));
  let objectFormat: "sha1" | "sha256" = "sha1";
  if (effective.config.has("extensions.objectformat")) {
    // Git's repository-format setup does not use the effective config stack.
    const result = yield* refs.run(["rev-parse", "--show-object-format"]);
    if (result.exitCode !== 0 || result.stderr !== "")
      return yield* gitExitError(result, "Could not read Git's object format.", "unsupported-layout");
    const format = result.stdout.trim();
    if (format !== "sha1" && format !== "sha256")
      return yield* repositoryError(
        "unsupported-layout",
        "The repository uses an unsupported object format.",
      );
    objectFormat = format;
  }
  return { ...session, ...effective, pin, refs, objectFormat };
});

export const openGitWorktreeAt = Effect.fnUntraced(function* (host: InertGitHost, location: Location) {
  return yield* openPin(host, yield* pinLocation(location));
});

const findLocation = Effect.fnUntraced(function* (root: string) {
  const physical = yield* gitFs(
    () => realpath(root),
    "The checkout directory does not exist.",
    "not-a-repository",
  );
  const gitDir = join(physical, ".git");
  const info = yield* gitFs(() => optionalStat(gitDir), "Could not read the checkout's Git metadata.");
  if (info === undefined)
    return yield* repositoryError("not-a-repository", "The directory has no Git checkout.");
  if (info.isDirectory()) {
    if (yield* gitFs(() => optionalStat(join(gitDir, "commondir")), "Could not verify Git metadata."))
      return yield* repositoryError(
        "git-redirected",
        "The main checkout names a different common directory.",
      );
    return { root: physical, gitDir, commonDir: gitDir };
  }
  if (!info.isFile())
    return yield* repositoryError("git-redirected", "The checkout's .git entry is not a file or directory.");
  const linked = yield* readLinkedWorktree(gitDir, proofFiles, realpathSync.native);
  if (linked?.listed !== true)
    return yield* repositoryError(
      "git-redirected",
      "The checkout's .git file does not lead to a trusted repository that lists this folder.",
    );
  return { root: linked.root, gitDir: linked.gitDir, commonDir: linked.commonDir };
});

export const openGitWorktree = Effect.fnUntraced(function* (host: InertGitHost, root: string) {
  return yield* openGitWorktreeAt(host, yield* findLocation(root));
});

export const enclosingCheckout = Effect.fnUntraced(function* (root: string) {
  let current = yield* gitFs(
    () => realpath(root),
    "The app root could not be inspected.",
    "not-a-repository",
  );
  while (true) {
    const entry = yield* gitFs(
      () => optionalStat(join(current, ".git")),
      "The checkout's Git entry could not be inspected.",
      "not-a-repository",
    );
    if (entry !== undefined) return current;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
});

export const pinGitWorktree = (host: InertGitHost, root: string) =>
  Effect.scoped(openGitWorktree(host, root)).pipe(Effect.map(({ pin }) => pin));

export const recheckGitWorktreePin = Effect.fnUntraced(function* (pin: GitWorktreePin) {
  const gitEntry = join(pin.root, ".git");
  const expected =
    pin.gitDir === pin.commonDir
      ? `Expected the original Git directory at ${JSON.stringify(gitEntry)}.`
      : `Expected a Git file at ${JSON.stringify(gitEntry)} pointing to ${JSON.stringify(pin.gitDir)}.`;
  const current = yield* findLocation(pin.root).pipe(
    Effect.catchIf(
      (error) => error.reason === "not-a-repository" || error.reason === "git-redirected",
      (error) => Effect.fail(repositoryError("git-redirected", `${error.message} ${expected}`, [gitEntry])),
    ),
  );
  const proof = yield* pinLocation(current);
  if (!Schema.toEquivalence(GitWorktreePin)(pin, proof))
    return yield* repositoryError(
      "git-redirected",
      `The checkout or its Git directories have been replaced. ${expected}`,
      [gitEntry],
    );
  return proof;
});

export const pinnedGit = Effect.fnUntraced(function* (host: InertGitHost, pin: GitWorktreePin) {
  return yield* openPin(host, yield* recheckGitWorktreePin(pin));
});

export type PinnedGit = Effect.Success<ReturnType<typeof pinnedGit>>;

const readCommit = Effect.fnUntraced(function* (git: Git, revision: string) {
  const result = yield* git.run(["rev-parse", "--verify", "--end-of-options", `${revision}^{commit}`]);
  const commit = result.stdout.trim();
  return {
    result,
    commit: result.exitCode === 0 && result.stderr === "" && oid(commit) ? commit : undefined,
  };
});

export const resolveCommit = (git: Git, revision: string) =>
  readCommit(git, revision).pipe(Effect.map(({ commit }) => commit));

export const requireCommit = Effect.fnUntraced(function* (git: Git, revision: string, message: string) {
  const { commit, result } = yield* readCommit(git, revision);
  return commit ?? (yield* gitExitError(result, message, "commit-missing"));
});
