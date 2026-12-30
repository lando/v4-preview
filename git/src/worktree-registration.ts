import { randomUUID } from "node:crypto";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { Effect, Result } from "effect";
import { copyRegular } from "./git-view.ts";
import { gitExitError, gitFs, gitOutput } from "./inert-git.ts";
import { type OwnedDirectory, openOwnedDirectory } from "./owned-directory.ts";
import { readRefStorage } from "./ref-mutation.ts";
import { type GitRepositoryError, repositoryError } from "./repository-error.ts";
import { removeGitFolder } from "./staging.ts";
import type { PinnedGit } from "./worktree-pin.ts";

const gitPath = (path: string) => path.split(sep).join("/");

const worktreeId = (path: string) => {
  const raw = basename(path);
  const output: string[] = [];
  let previous = "";
  for (const character of raw) {
    if (character === "\0") break;
    if (character === ".") {
      if (previous === ".") output.pop();
      output.push(".");
    } else if (character === "{" && previous === "@") {
      output.push("-");
    } else {
      const code = character.codePointAt(0) ?? 0;
      const forbidden = character === "*" || code <= 0x1f || code === 0x7f || " :?\\^~".includes(character);
      output.push(forbidden ? "-" : character);
    }
    previous = character;
  }
  if (output[0] === ".") output[0] = "-";
  let name = output.join("");
  while (name.endsWith(".lock")) name = name.slice(0, -".lock".length);
  return name === "" ? "worktree" : name;
};

const worktreesDirectory = Effect.fnUntraced(function* (commonDir: string) {
  const path = join(commonDir, "worktrees");
  const redirected = () =>
    repositoryError("git-redirected", "The repository's worktree directory is redirected.", [path]);
  const common = yield* openOwnedDirectory(commonDir);
  return yield* Effect.gen(function* () {
    const existing = yield* common.stat("worktrees");
    if (existing !== undefined) {
      if (!existing.isDirectory() || existing.isSymbolicLink()) return yield* redirected();
      return yield* common.openDirectory("worktrees");
    }
    const created = yield* common.createDirectory("worktrees", 0o755);
    if (created !== undefined) return created;
    // Another process created it between the stat and the mkdir.
    const current = yield* common.stat("worktrees");
    if (current === undefined || !current.isDirectory() || current.isSymbolicLink())
      return yield* redirected();
    return yield* common.openDirectory("worktrees");
  }).pipe(Effect.ensuring(common.close));
});

const removeOwnedDirectory = Effect.fnUntraced(function* (admin: OwnedDirectory) {
  if (!(yield* admin.isCurrent)) return;
  const parent = yield* openOwnedDirectory(dirname(admin.path)).pipe(Effect.result);
  if (Result.isFailure(parent)) return;
  yield* parent.success.remove(basename(admin.path)).pipe(Effect.ignore);
  yield* parent.success.close;
});

/**
 * Claim `<common>/worktrees/<id>` with an exclusive mkdir and the numeric suffix Git uses on
 * collisions, locking it as "initializing" at once so prune and gc cannot remove it before the
 * registration is complete.
 */
export const claimWorktreeAdmin = Effect.fnUntraced(function* (commonDir: string, path: string) {
  const worktrees = yield* worktreesDirectory(commonDir);
  const base = worktreeId(path);
  return yield* Effect.gen(function* () {
    for (let suffix = 0; suffix < 100_000; suffix++) {
      const id = suffix === 0 ? base : `${base}${suffix}`;
      const admin = yield* worktrees.createDirectory(id, 0o755);
      if (admin === undefined) continue;
      const locked = yield* Effect.uninterruptible(admin.writeFile("locked", "initializing", 0o644)).pipe(
        Effect.result,
      );
      if (locked._tag === "Failure") {
        yield* removeOwnedDirectory(admin);
        yield* admin.close;
        return yield* Effect.fail(locked.failure);
      }
      return admin;
    }
    return yield* repositoryError("git-failed", "Git worktree directories are exhausted.", [
      join(worktrees.path, base),
    ]);
  }).pipe(Effect.ensuring(worktrees.close));
});

const copyDirectory = (source: string, target: OwnedDirectory): Effect.Effect<void, GitRepositoryError> =>
  Effect.fnUntraced(function* () {
    const entries = yield* gitFs(
      () => readdir(source, { withFileTypes: true }),
      "Could not read the new worktree's reftable stack.",
    );
    for (const entry of entries) {
      const from = join(source, entry.name);
      if (entry.isDirectory()) {
        const child = yield* target.makeDirectory(entry.name, 0o755);
        yield* copyDirectory(from, child).pipe(Effect.ensuring(child.close));
      } else if (!(yield* target.copyFile(entry.name, from, 0o644)))
        return yield* repositoryError("git-failed", "The new worktree's reftable stack is incomplete.");
    }
  })();

const worktreeConfigEnabled = (config: ReadonlyMap<string, string>) => {
  const value = config.get("extensions.worktreeconfig");
  return value !== undefined && !/^(?:false|no|off|0)?$/iu.test(value);
};

const copyWorktreeConfig = Effect.fnUntraced(function* (repo: PinnedGit, admin: OwnedDirectory) {
  const target = join(repo.directory, "config.worktree");
  // Git copies the current worktree's own config.worktree, not the common directory's.
  if (!(yield* copyRegular(join(repo.pin.gitDir, "config.worktree"), target))) return;
  for (const key of [
    "core.worktree",
    "core.bare",
    "core.sparseCheckout",
    "core.sparseCheckoutCone",
    "index.sparse",
  ]) {
    const unset = yield* repo.git().run(["config", "--file", target, "--no-includes", "--unset-all", key]);
    // Git exits 5 when the key is absent.
    if (unset.exitCode !== 0 && unset.exitCode !== 5)
      return yield* gitExitError(unset, "Could not prepare the new worktree's configuration.");
  }
  if (!(yield* admin.copyFile("config.worktree", target, 0o644)))
    return yield* repositoryError("git-failed", "The new worktree's configuration was not prepared.");
});

const writeReftableStack = Effect.fnUntraced(function* (
  repo: PinnedGit,
  admin: OwnedDirectory,
  branch: string,
) {
  const init = join(repo.directory, `reftable-init-${randomUUID()}`);
  yield* Effect.uninterruptible(
    gitFs(() => mkdir(init, { mode: 0o700 }), "Could not prepare the new worktree's reftable stack."),
  );
  const copy = Effect.gen(function* () {
    yield* gitOutput(repo.git(), [
      "init",
      "--quiet",
      "--bare",
      "--template=",
      "--ref-format=reftable",
      `--object-format=${repo.objectFormat}`,
      `--initial-branch=${branch}`,
      init,
    ]);
    const refs = yield* admin.makeDirectory("refs", 0o755);
    yield* Effect.gen(function* () {
      const reftable = yield* admin.makeDirectory("reftable", 0o755);
      yield* copyDirectory(join(init, "reftable"), reftable).pipe(Effect.ensuring(reftable.close));
      yield* refs.copyFile("heads", join(init, "refs", "heads"), 0o644);
    }).pipe(Effect.ensuring(refs.close));
    yield* admin.copyFile("HEAD", join(init, "HEAD"), 0o644);
  });
  yield* Effect.ensuring(
    copy,
    Effect.uninterruptible(
      gitFs(() => removeGitFolder(init), "Could not remove the temporary reftable directory.").pipe(
        Effect.catch(() => Effect.void),
      ),
    ),
  );
});

/** Write every metadata file except `gitdir`, which publishes the registration. */
export const writeWorktreeAdmin = Effect.fnUntraced(function* (
  repo: PinnedGit,
  input: { readonly admin: OwnedDirectory; readonly branch: string; readonly indexSource: string },
) {
  const { admin, branch, indexSource } = input;
  const storage = yield* readRefStorage(repo);
  yield* admin.writeFile("commondir", "../..\n", 0o644);
  if (worktreeConfigEnabled(repo.config)) yield* copyWorktreeConfig(repo, admin);
  if (storage === "reftable") {
    yield* writeReftableStack(repo, admin, branch);
  } else {
    const refs = yield* admin.makeDirectory("refs", 0o755);
    yield* refs.close;
    yield* admin.writeFile("HEAD", `ref: refs/heads/${branch}\n`, 0o644);
  }
  if (!(yield* admin.copyFile("index", indexSource, 0o644)))
    return yield* repositoryError("git-failed", "The new worktree's Git index was not produced.");
});

export const writeWorktreePointer = Effect.fnUntraced(function* (adminDir: string, pointerPath: string) {
  yield* Effect.uninterruptible(
    gitFs(
      () =>
        writeFile(join(pointerPath, ".git"), `gitdir: ${gitPath(adminDir)}\n`, {
          mode: 0o644,
          flag: "wx",
        }),
      "Could not write the new worktree's Git pointer.",
      "git-redirected",
    ),
  );
});

/** Publish the backlink last, after the checkout is at its final path, so Git lists a complete worktree. */
export const publishWorktreeGitdir = Effect.fnUntraced(function* (
  admin: OwnedDirectory,
  pointerPath: string,
) {
  yield* admin.writeFile("gitdir", `${gitPath(join(pointerPath, ".git"))}\n`, 0o644);
});

export const unlockWorktreeAdmin = Effect.fnUntraced(function* (admin: OwnedDirectory) {
  yield* admin.unlink("locked");
});

export const removeWorktreeAdmin = Effect.fnUntraced(function* (admin: OwnedDirectory) {
  yield* Effect.uninterruptible(removeOwnedDirectory(admin));
});
