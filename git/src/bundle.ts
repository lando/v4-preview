import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { byteLimit, completePack, discardPayload, stageBundle, transferRef } from "./bundle-pack.ts";
import { presentCommits, revisions, treeContainsPath } from "./commits.ts";
import { openWorktreeView } from "./git-view.ts";
import { isShallowRepository } from "./incomplete-history.ts";
import {
  type InertGitHost,
  gitExitError,
  gitFs,
  gitOutput,
  oid,
  optionalStat,
  stagePath,
  writeGitPayload,
} from "./inert-git.ts";
import { type WorkspaceRefMove, publishWorkspaceRefs } from "./ref-mutation.ts";
import { repositoryError } from "./repository-error.ts";
import { type GitWorktreePin, pinnedGit, recheckGitWorktreePin } from "./worktree-pin.ts";

export const createGitBundle = Effect.fnUntraced(function* (
  host: InertGitHost,
  pin: GitWorktreePin,
  options: {
    readonly commits: readonly [string, ...string[]];
    readonly have: readonly string[];
    readonly maxBytes: number;
  },
) {
  if (options.have.length > 64 || !byteLimit(options.maxBytes))
    return yield* repositoryError("too-large", "The Git transfer byte or prerequisite limit is invalid.");
  if (!options.commits.every(oid))
    return yield* repositoryError("commit-missing", "A full Git commit ID is required.");
  const repo = yield* pinnedGit(host, pin);
  const { commits } = options;
  if ((yield* presentCommits(repo.refs, commits)).size !== commits.length)
    return yield* repositoryError("commit-missing", "The transfer commit is not present.");
  const have = yield* presentCommits(repo.refs, options.have.filter(oid));
  if (have.size > 0) {
    const missing = yield* gitOutput(
      repo.refs,
      ["rev-list", "--max-count=1", "--stdin"],
      revisions(commits, have),
      "incomplete-history",
    );
    if (missing === "") {
      yield* recheckGitWorktreePin(pin);
      return { transfer: "none" } as const;
    }
  }
  if (yield* isShallowRepository(repo.refs))
    return yield* repositoryError(
      "incomplete-history",
      "A shallow checkout cannot provide complete Git history.",
    );
  const view = yield* openWorktreeView(host, repo, { head: commits[0] });
  yield* Effect.uninterruptible(
    gitFs(async () => {
      await mkdir(join(view.dir, "refs", "lando", "transfer"), { recursive: true, mode: 0o700 });
      for (const [at, commit] of commits.entries())
        await writeFile(join(view.dir, transferRef(at)), `${commit}\n`, { mode: 0o600 });
    }, "Could not prepare the private Git transfer refs."),
  );
  const path = yield* stagePath(host, "bundle");
  return yield* Effect.gen(function* () {
    const bundle = yield* Effect.scoped(
      writeGitPayload(
        view.git.stream([
          "bundle",
          "create",
          "-",
          ...commits.map((_, at) => transferRef(at)),
          "--not",
          ...have,
        ]),
        { path, maxBytes: options.maxBytes },
        "incomplete-history",
      ),
    );
    yield* recheckGitWorktreePin(pin);
    return { transfer: "bundle", ...bundle } as const;
  }).pipe(Effect.onExit((exit) => (exit._tag === "Failure" ? discardPayload(path) : Effect.void)));
});

export const quarantineGitBundle = Effect.fnUntraced(function* (options: {
  readonly host: InertGitHost;
  readonly pin: GitWorktreePin;
  readonly bundle: AsyncIterable<Uint8Array>;
  readonly commits: readonly [string, ...string[]];
  readonly sha256: string;
  readonly maxBytes: number;
  readonly maxExpandedBytes: number;
}) {
  const { host, pin, commits, sha256, maxBytes, maxExpandedBytes } = options;
  if (!byteLimit(maxBytes) || !byteLimit(maxExpandedBytes))
    return yield* repositoryError("too-large", "The Git bundle byte limit is invalid.");
  if (!commits.every(oid) || !/^[a-f0-9]{64}$/u.test(sha256))
    return yield* repositoryError("invalid-bundle", "The advertised bundle digest or commit is invalid.");
  const repo = yield* pinnedGit(host, pin);
  const payload = yield* stageBundle(host, options.bundle, maxBytes);
  return yield* Effect.gen(function* () {
    if (payload.sha256 !== sha256)
      return yield* repositoryError("invalid-bundle", "The Git bundle digest does not match.");
    const input = { ...payload, commits, maxExpandedBytes };
    const verified = yield* completePack(host, repo, input);
    const importRefs = (moves: readonly WorkspaceRefMove[]) =>
      Effect.scoped(
        Effect.gen(function* () {
          const current = yield* pinnedGit(host, pin);
          const pack = yield* completePack(host, current, input);
          const objectDir = join(pin.commonDir, "objects");
          const packDir = yield* gitFs(
            () => optionalStat(join(objectDir, "pack")),
            "Could not inspect the target pack directory.",
          );
          if (packDir !== undefined && !packDir.isDirectory())
            return yield* repositoryError("git-redirected", "The target Git pack directory is redirected.");
          const receiver = current.git({
            GIT_DIR: pack.dir,
            GIT_WORK_TREE: pin.root,
            GIT_OBJECT_DIRECTORY: objectDir,
          });
          const copied = yield* receiver.run(
            ["-c", "transfer.fsckObjects=true", "index-pack", "--stdin", "--strict"],
            {
              stdinStream: Bun.file(pack.pack).stream(),
            },
          );
          if (copied.exitCode !== 0)
            return yield* gitExitError(copied, "Git could not import the verified pack.", "invalid-bundle");
          yield* publishWorkspaceRefs(current, moves);
        }),
      );
    return {
      /** Received objects that no repository holds yet. */
      objects: join(verified.dir, "objects"),
      containsPath: (commit: string, path: string) => treeContainsPath(verified.git, commit, path),
      /** Keep the commits in the repository under workspace refs. */
      import: importRefs,
    };
  }).pipe(Effect.onExit((exit) => (exit._tag === "Failure" ? discardPayload(payload.path) : Effect.void)));
});
