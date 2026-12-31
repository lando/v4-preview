import { readFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { mapFailures } from "@lando/sdk/command-result";
import { Effect, Result } from "effect";
import { completeCommits, historyProof } from "./commits.ts";
import {
  type InertGitHost,
  alternateObjects,
  gitExitError,
  gitFs,
  gitOutput,
  oid,
  optionalStat,
} from "./inert-git.ts";
import { isLiteralGitRef } from "./ref.ts";
import { worktreeSelectors } from "./repository-config.ts";
import { GitRepositoryError, repositoryError } from "./repository-error.ts";
import { type GitWorktreePin, type PinnedGit, pinnedGit, recheckGitWorktreePin } from "./worktree-pin.ts";

const protectReftable = Effect.fnUntraced(function* (directory: string) {
  const stack = join(directory, "reftable");
  const list = join(stack, "tables.list");
  const redirected = repositoryError(
    "git-redirected",
    "The Git reftable storage is redirected or incomplete.",
  );
  const inspect = (path: string) =>
    gitFs(() => optionalStat(path), "Could not inspect Git reftable metadata.");
  if (!(yield* inspect(stack))?.isDirectory()) return yield* redirected;
  let previous: string | undefined;
  while (true) {
    if (!(yield* inspect(list))?.isFile()) return yield* redirected;
    const text = yield* gitFs(
      (signal) => readFile(list, { encoding: "utf8", signal }),
      "Could not read the Git reftable list.",
    );
    const names = text.split("\n");
    if (
      names.pop() !== "" ||
      new Set(names).size !== names.length ||
      names.some((name) => !/^[a-z0-9][a-z0-9._-]*\.(?:ref|log)$/iu.test(name))
    )
      return yield* repositoryError(
        "unsupported-layout",
        "The Git reftable list contains invalid table names.",
      );
    const tables = yield* Effect.forEach(names, (name) => inspect(join(stack, name)));
    if (tables.some((table) => table !== undefined && !table.isFile())) return yield* redirected;
    if (!tables.includes(undefined)) return;
    // Another Git process lists its new tables before it deletes the ones they replace.
    if (text === previous) return yield* redirected;
    previous = text;
  }
});

export const readRefStorage = Effect.fnUntraced(function* (repo: PinnedGit) {
  const { commonDir } = repo.pin;
  // Git selects its ref backend from the common config file, not the effective config stack.
  const storage = yield* repo
    .git()
    .run([
      "config",
      "--file",
      join(commonDir, "config"),
      "--no-includes",
      "--null",
      "--get-all",
      "extensions.refstorage",
    ]);
  const unset = storage.exitCode === 1 && storage.stdout === "" && storage.stderr === "";
  if (!unset && (storage.exitCode !== 0 || storage.stderr !== ""))
    return yield* gitExitError(storage, "Could not read Git's ref storage configuration.");
  const formats = storage.stdout.split("\0");
  if (formats.pop() !== "" || formats.some((format) => format !== "files" && format !== "reftable"))
    return yield* repositoryError("unsupported-layout", "Git configuration selects unsupported ref storage.");
  return formats.at(-1) === "reftable" ? ("reftable" as const) : ("files" as const);
});

const protectFiles = Effect.fnUntraced(function* (directory: string, names: readonly string[]) {
  for (const name of names) {
    const parts = name.split("/");
    let path = directory;
    for (const [at, part] of parts.entries()) {
      path = join(path, part);
      const info = yield* gitFs(() => optionalStat(path), "Could not inspect Git ref metadata.");
      if (info === undefined) break;
      if (!(at === parts.length - 1 ? info.isFile() : info.isDirectory()))
        return yield* repositoryError("git-redirected", "The Git ref or its parent directory is redirected.");
    }
  }
});

const protectRefStorage = Effect.fnUntraced(function* (repo: PinnedGit, names: readonly string[]) {
  const { commonDir, gitDir } = yield* recheckGitWorktreePin(repo.pin);
  const format = yield* readRefStorage(repo);
  if (format === "reftable") {
    yield* protectReftable(commonDir);
    if (gitDir !== commonDir) yield* protectReftable(gitDir);
  } else {
    yield* protectFiles(commonDir, [
      ...names.flatMap((name) => [name, `logs/${name}`]),
      "HEAD",
      "logs/HEAD",
      "packed-refs",
    ]);
    if (gitDir !== commonDir) yield* protectFiles(gitDir, ["HEAD", "logs/HEAD"]);
  }
  return format;
});

const readHostGitVersion = Effect.fnUntraced(function* (repo: PinnedGit) {
  const version = (yield* gitOutput(repo.git(), ["--version"])).trim();
  const [, major, minor] = /^git version (\d+)\.(\d+)\.\d+(?:[. +][\w. +()-]+)?$/u.exec(version) ?? [];
  if (major === undefined || minor === undefined || Number(major) < 2)
    return yield* new GitRepositoryError({
      reason: "git-unavailable",
      message: "Host Git reported an unrecognized version; refs were not updated.",
      remediation: "Install a supported Git release, make sure it is on PATH, and retry.",
    });
  return { major: Number(major), minor: Number(minor) };
});

// Older ref backends read the project's config, and a reflog line includes the committer identity.
const committerIdentity = {
  GIT_COMMITTER_NAME: "Lando",
  GIT_COMMITTER_EMAIL: "lando@lando.invalid",
} as const;

const openRefMutation = Effect.fnUntraced(function* (repo: PinnedGit) {
  const { major, minor } = yield* readHostGitVersion(repo);
  const { commonDir } = yield* recheckGitWorktreePin(repo.pin);
  const privateBackend = major > 2 || minor >= 54;
  const rawLookup = major > 2 || minor >= 43;
  let format = privateBackend ? yield* readRefStorage(repo) : undefined;
  let git = repo.git({ ...worktreeSelectors(repo.pin), ...committerIdentity });
  // Git 2.54 introduced both configured hooks and an independently selectable ref backend.
  if (privateBackend) {
    const dir = join(repo.directory, "ref-mutation");
    yield* gitOutput(repo.git({ GIT_DIR: dir }), [
      "init",
      "--quiet",
      "--bare",
      "--template=",
      "--initial-branch=main",
      "--ref-format=files",
      `--object-format=${repo.objectFormat}`,
    ]);
    const refBackend = `${format}://${commonDir.split(sep).join("/")}`;
    yield* gitOutput(repo.git(), [
      "config",
      "--file",
      join(dir, "config"),
      "core.repositoryformatversion",
      "1",
    ]);
    yield* gitOutput(repo.git(), [
      "config",
      "--file",
      join(dir, "config"),
      "extensions.refStorage",
      refBackend,
    ]);
    git = repo.git({
      GIT_DIR: dir,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: alternateObjects(commonDir),
      ...committerIdentity,
    });
  }
  const protectStorage = Effect.fnUntraced(function* (names: readonly string[]) {
    const current = yield* protectRefStorage(repo, names);
    if (format === undefined) format = current;
    else if (current !== format)
      return yield* repositoryError("unstable", "Git's ref storage changed during the operation.");
  });
  const protect = Effect.fnUntraced(function* (ref: string) {
    yield* protectStorage([ref]);
    const symbolic = yield* git.run(["symbolic-ref", "--quiet", ...(rawLookup ? ["--no-recurse"] : []), ref]);
    if (symbolic.exitCode === 0)
      return yield* repositoryError("ref-conflict", "The destination Git ref is symbolic.");
    if (symbolic.exitCode !== 1 && symbolic.exitCode !== 128)
      return yield* gitExitError(symbolic, "The destination Git ref could not be verified.");
  });
  /** The commit a ref names, or undefined when no ref has that name. */
  const read = Effect.fnUntraced(function* (ref: string, options?: { readonly protected?: true }) {
    if (options?.protected !== true) yield* protect(ref);
    for (let retry = true; ; retry = false) {
      const found = yield* git.run(["show-ref", "--verify", "--", ref]);
      const id = found.stdout.split(" ", 1)[0] ?? "";
      if (found.exitCode === 0 && found.stderr === "" && oid(id)) return id;
      // Verification can also miss a broken ref. Older files backends lack a raw lookup.
      if (found.exitCode !== 0 && rawLookup) {
        const raw = yield* git.run(["show-ref", "--exists", ref]);
        if (raw.exitCode === 2) return undefined;
      } else if (
        found.exitCode !== 0 &&
        (yield* gitFs(() => optionalStat(join(commonDir, ref)), "Could not verify the loose Git ref.")) ===
          undefined
      )
        return undefined;
      // Another process can create the ref between the two lookups. A broken one fails again.
      if (!retry)
        return yield* gitExitError(found, "The destination Git ref could not be verified.", "ref-conflict");
    }
  });
  /** Why Git did not move a ref whose value is still the expected one. */
  const updateError = Effect.fnUntraced(function* (ref: string, result: Parameters<typeof gitExitError>[0]) {
    const lock = join(commonDir, format === "reftable" ? join("reftable", "tables.list") : ref);
    const path = `${lock}.lock`;
    if ((yield* gitFs(() => optionalStat(path), "Could not inspect the Git ref lock.")) === undefined)
      return yield* gitExitError(result, "Git could not update the ref.");
    return yield* new GitRepositoryError({
      reason: "git-failed",
      message: `Git could not update the ref because it is locked by ${path}.`,
      remediation: `If no other Git command is running in the project, a killed one left the lock behind: delete ${path}. Then run the command again.`,
      paths: [path],
    });
  });
  return { ...git, protectStorage, protect, read, updateError };
});

// Another Git command can hold a ref lock for longer than Git's default wait of 100 ms on a busy machine.
const patientRefLocks = ["-c", "core.filesRefLockTimeout=2000", "-c", "reftable.lockTimeout=2000"] as const;

const requireWorkspaceRef = (ref: string) =>
  /^refs\/lando\/workspaces\/[^/]+$/u.test(ref) && isLiteralGitRef(ref)
    ? Effect.void
    : Effect.fail(repositoryError("ref-conflict", "Choose a ref named refs/lando/workspaces/<name>."));

export type WorkspaceRefMove = {
  readonly ref: string;
  readonly commit: string;
  /** The commit the caller last saw at the ref, or undefined when there was no ref. */
  readonly expected: string | undefined;
};

/**
 * Move workspace refs, all or none, from the expected values to commits the repository holds with their whole
 * history. A ref with any other value is left alone and fails `ref-conflict`, except a single one that already
 * names the commit. The refs keep a reflog, so commits an earlier fetch brought in stay recoverable after the
 * workspace rewrites its history, for as long as Git keeps reflog entries (30 days by default).
 */
export const publishWorkspaceRefs = Effect.fnUntraced(function* (
  repo: PinnedGit,
  moves: readonly WorkspaceRefMove[],
) {
  const names = moves.map(({ ref }) => ref);
  yield* Effect.forEach(names, requireWorkspaceRef, { discard: true });
  const single = moves.length === 1 ? moves[0] : undefined;
  const git = yield* openRefMutation(repo);
  let uncertain = false;
  const orUncertain = <A>(effect: Effect.Effect<A, GitRepositoryError>) =>
    Effect.tapError(effect, () =>
      Effect.sync(() => {
        uncertain = true;
      }),
    );
  const transaction = (lines: readonly string[]) =>
    git.run(
      [
        ...patientRefLocks,
        "update-ref",
        "--no-deref",
        "--create-reflog",
        "-m",
        "lando: fetch workspace",
        "--stdin",
      ],
      { stdin: lines.map((line) => `${line}\n`).join("") },
    );
  const moved = (ref: string, expected: string | undefined) =>
    repositoryError(
      "ref-conflict",
      expected === undefined
        ? `${ref} already names another commit.`
        : "Another command moved the Git ref first.",
    );
  yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      if (single === undefined) yield* restore(git.protectStorage(names));
      else {
        const previous = yield* restore(git.read(single.ref));
        if (previous === single.commit) return;
        if (previous !== single.expected) return yield* moved(single.ref, single.expected);
      }
      const proof = yield* restore(
        historyProof(
          repo,
          moves.map(({ commit }) => commit),
        ),
      );
      if (!(yield* restore(proof)))
        return yield* repositoryError("commit-missing", "Part of the commit's history is missing.");
      const updated = yield* transaction(
        moves.map(
          ({ ref, commit, expected }) => `update ${ref} ${commit} ${expected ?? "0".repeat(commit.length)}`,
        ),
      ).pipe(orUncertain);
      if (updated.exitCode !== 0) {
        if (single === undefined)
          return yield* gitExitError(updated, "Git could not create the refs.", "ref-conflict");
        const { ref, commit, expected } = single;
        const current = yield* restore(git.read(ref));
        if (current === commit) return;
        return yield* current === expected ? git.updateError(ref, updated) : moved(ref, expected);
      }
      // Git maintenance in the repository can drop objects that nothing named until now. Only proof of that
      // takes the refs away again: an interruption or a failed check says nothing about the commits.
      if (yield* restore(proof).pipe(orUncertain)) return;
      yield* Effect.gen(function* () {
        yield* git.protectStorage(names);
        const undo = yield* transaction(
          moves.map(({ ref, commit, expected }) =>
            expected === undefined ? `delete ${ref} ${commit}` : `update ${ref} ${expected} ${commit}`,
          ),
        );
        if (undo.exitCode !== 0)
          return yield* gitExitError(undo, "Could not roll back the Git refs.", "ref-conflict");
      }).pipe(orUncertain, Effect.ignore);
      return yield* repositoryError("incomplete-history", "The published Git commit is no longer complete.");
    }),
  ).pipe(
    mapFailures((error) =>
      uncertain
        ? new GitRepositoryError({
            ...error,
            message: `${names.map((name) => JSON.stringify(name)).join(", ")} may have been updated. ${error.message}`,
            remediation: `Check the ref before retrying. ${error.remediation}`,
          })
        : error,
    ),
  );
});

/** The commit a workspace's ref names, or undefined when there is no such ref. */
export const readWorkspaceRef = (host: InertGitHost, pin: GitWorktreePin, ref: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* requireWorkspaceRef(ref);
      const git = yield* openRefMutation(yield* pinnedGit(host, pin));
      return yield* git.read(ref);
    }),
  );

/**
 * Create a local branch atomically only while it does not exist, keeping a reflog. The returned
 * cleanup deletes the branch only when it still names this commit, so a concurrent update is kept.
 */
export const createWorktreeBranch = Effect.fnUntraced(function* (
  repo: PinnedGit,
  input: { readonly branch: string; readonly commit: string; readonly message: string },
) {
  const { branch, commit, message } = input;
  if (!isLiteralGitRef(branch) || branch.startsWith("refs/") || branch === "HEAD")
    return yield* repositoryError("ref-conflict", "Choose a valid local branch name.");
  if (!oid(commit)) return yield* repositoryError("commit-missing", "A full Git commit ID is required.");
  const ref = `refs/heads/${branch}`;
  const git = yield* openRefMutation(repo);
  if ((yield* git.read(ref)) !== undefined)
    return yield* repositoryError("ref-conflict", "The worktree branch already exists.");
  let uncertain = false;
  const deleteIfCommit = Effect.gen(function* () {
    yield* git.protect(ref);
    const current = yield* git.read(ref, { protected: true }).pipe(Effect.result);
    if (Result.isFailure(current) || current.success !== commit) return;
    const deleted = yield* git.run(["update-ref", "--no-deref", "-d", ref, commit]);
    if (deleted.exitCode !== 0) {
      const after = yield* git.read(ref).pipe(Effect.result);
      if (Result.isFailure(after) || after.success === commit)
        return yield* gitExitError(deleted, "Could not roll back the worktree branch.", "ref-conflict");
    }
  });
  const cleanup = Effect.gen(function* () {
    if (uncertain) yield* deleteIfCommit;
  }).pipe(Effect.ignore, Effect.uninterruptible);
  const create = Effect.gen(function* () {
    uncertain = true;
    const updated = yield* git.run([
      "update-ref",
      "--no-deref",
      "--create-reflog",
      "-m",
      message,
      ref,
      commit,
      "0".repeat(commit.length),
    ]);
    if (updated.exitCode !== 0) {
      uncertain = false;
      const exists = yield* git.read(ref).pipe(Effect.result);
      if (Result.isSuccess(exists) && exists.success !== undefined)
        return yield* repositoryError("ref-conflict", "The worktree branch already exists.");
      return yield* gitExitError(updated, "Git could not create the worktree branch.");
    }
    uncertain = false;
    return { ref, deleteIfCommit };
  });
  return yield* create.pipe(Effect.onExit((exit) => (exit._tag === "Failure" ? cleanup : Effect.void)));
});

/** Record workspace commits that this repository already holds. A bundle import does the same for new ones. */
export const setWorkspaceRefs = (
  host: InertGitHost,
  pin: GitWorktreePin,
  moves: readonly WorkspaceRefMove[],
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const repo = yield* pinnedGit(host, pin);
      const commits = moves.map(({ commit }) => commit);
      if (!(yield* completeCommits(repo.refs, commits)))
        return yield* repositoryError(
          "commit-missing",
          "The workspace commit is not available with all its files.",
        );
      yield* publishWorkspaceRefs(repo, moves);
    }),
  );
