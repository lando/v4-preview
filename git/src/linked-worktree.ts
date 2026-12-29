import { realpathSync } from "node:fs";
import { posix, win32 } from "node:path";
import { Effect } from "effect";

export type LinkedWorktree = {
  /** Whether the repository's own record names this folder. */
  readonly listed: boolean;
  /** The worktree folder, `<common>/worktrees/<id>`, and `<common>`, behind every link. */
  readonly root: string;
  readonly gitDir: string;
  readonly commonDir: string;
  /** The path as the gitfile spells it. */
  readonly gitPath: string;
};

export type LinkedWorktreeFiles = {
  readonly exists: (path: string) => Effect.Effect<boolean, unknown>;
  readonly stat: (path: string) => Effect.Effect<{ readonly isFile: boolean }, unknown>;
  readonly readText: (path: string) => Effect.Effect<string, unknown>;
};

const windowsDrivePath = /^[A-Za-z]:[\\/]/u;

/**
 * A metadata path Git resolves on this host. Git for Windows writes forward slashes, absolute with a
 * drive or relative, so any other Windows spelling (backslashes, no drive, UNC, `C:repo`) is refused.
 */
const metadataPath = (text: string, windowsHost: boolean): string | null => {
  const value = text.replace(/[\r\n]+$/u, "");
  if (value.length === 0 || /[\r\n\0]/u.test(value)) return null;
  const refused = windowsHost
    ? /^\/|\\|^[A-Za-z]:(?!\/)/u.test(value)
    : !value.startsWith("/") && win32.isAbsolute(value);
  return refused ? null : value;
};

/** Spellings of one path on a disk that ignores case and Unicode normalization, as on macOS. */
const foldPath = (path: string): string => path.normalize("NFC").toLowerCase();

const isInside = (host: typeof posix, folder: string, path: string): boolean => {
  const relative = host.relative(folder, path);
  return !host.isAbsolute(relative) && relative.split(host.sep)[0] !== "..";
};

/**
 * Whether a directory lies inside another repository. A container that has that repository mounted can
 * build or replace anything in it, `HEAD` included, but cannot rename the mounted folder itself.
 */
const isInsideRepository = Effect.fnUntraced(function* (
  host: typeof posix,
  directory: string,
  files: LinkedWorktreeFiles,
) {
  for (let folder = host.dirname(directory); ; folder = host.dirname(folder)) {
    if (/\.git$/iu.test(folder)) return true;
    const head = host.join(folder, "HEAD");
    if ((yield* files.exists(head)) && (yield* files.stat(head)).isFile) return true;
    if (host.dirname(folder) === folder) return false;
  }
});

/**
 * Read a folder's gitfile and prove which repository it belongs to.
 *
 * A container can write the gitfile, so naming a repository there proves nothing. The proof is
 * `<common>/worktrees/<id>/gitdir`, which `git worktree add` writes on the repository's side. It counts
 * only when `<common>` is where that directory physically is, and is in no folder the worktree's
 * containers could have built it in: the worktree, or another repository.
 */
export const readLinkedWorktree: (
  gitFile: string,
  files: LinkedWorktreeFiles,
  physicalPath?: (path: string) => string,
) => Effect.Effect<LinkedWorktree | null> = Effect.fnUntraced(
  function* (
    gitFile: string,
    files: LinkedWorktreeFiles,
    physicalPath: (path: string) => string = realpathSync.native,
  ) {
    const windowsHost = windowsDrivePath.test(gitFile);
    if (!(windowsHost || gitFile.startsWith("/"))) return null;
    const host = windowsHost ? win32 : posix;
    const givenRoot = host.dirname(gitFile);
    if (!(yield* files.stat(gitFile)).isFile) return null;
    const content = yield* files.readText(gitFile);
    if (!content.startsWith("gitdir: ")) return null;
    const gitPath = metadataPath(content.slice("gitdir: ".length), windowsHost);
    if (gitPath === null) return null;

    // `physicalPath` reads the host itself, so the service must first allow the path: linting a candidate refuses it.
    const namedGitDir = host.resolve(givenRoot, gitPath);
    yield* files.stat(namedGitDir);
    const physical = (candidate: string) => Effect.try(() => physicalPath(candidate));
    const root = yield* physical(givenRoot);
    const gitDir = yield* physical(namedGitDir);
    const worktrees = host.dirname(gitDir);
    const commonDir = host.dirname(worktrees);
    if (host.basename(worktrees) !== "worktrees" || host.parse(commonDir).root === commonDir) return null;
    if (isInside(host, root, gitDir) || (yield* isInsideRepository(host, commonDir, files))) return null;

    const read = (name: string) =>
      Effect.map(files.readText(host.join(gitDir, name)), (text) => metadataPath(text, windowsHost));
    const common = yield* read("commondir");
    if (common === null || host.isAbsolute(common) || host.resolve(gitDir, common) !== commonDir) return null;
    if (!(yield* files.stat(host.join(commonDir, "HEAD"))).isFile) return null;

    const recorded = yield* read("gitdir");
    if (recorded === null) return null;
    // Compare the text. A container can put a link to this app in a folder another repository records.
    const recordedPath = host.resolve(gitDir, recorded);
    const rootGitFiles = [root, givenRoot].map((folder) => host.join(folder, ".git"));
    let listed = rootGitFiles.some((path) => host.relative(path, recordedPath) === "");
    if (!listed && rootGitFiles.some((path) => foldPath(path) === foldPath(recordedPath))) {
      // Only the disk knows whether a spelling that differs in case or normalization is the same folder.
      const recordedRoot = yield* physical(host.dirname(recordedPath)).pipe(
        Effect.catch(() => Effect.succeed(null)),
      );
      listed = recordedRoot === root;
    }
    return { listed, root, gitDir, commonDir, gitPath };
  },
  Effect.catch(() => Effect.succeed(null)),
);
