import { randomUUID } from "node:crypto";
import { linkSync, lstatSync, renameSync, unlinkSync } from "node:fs";
import { type FileHandle, lstat, mkdir, open, readdir, realpath, rm, rmdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { FileIoError, errnoCode, isErrnoCode, safeFileIoError } from "@lando/sdk/errors";
import { syncDirectory } from "@lando/state-store/atomic";
import type { PrivateFileAccess } from "@lando/state-store/private-file-access";
import { Effect, Exit } from "effect";
import { type ManagedFileTransactionError, batchError, toBatchError } from "./batch-error.ts";
import { createFileMode } from "./batch-plan.ts";
import { makeBatchRecovery } from "./batch-recovery.ts";
import { ensureContainedDirectories, syncUniqueDirectories } from "./fs-directories.ts";
import { PathSafetyError, PublishConflictError, resolveContainedPath, statMaybe } from "./fs-safety.ts";
import { createCompleteTempFile, linkFailure } from "./publish.ts";

const STAGE_PREFIX = ".lando-create-";
const freshStageName = () => `${STAGE_PREFIX}${randomUUID()}`;
const STAGE_NAME = /^\.lando-create-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;

/** The name of a folder a killed create can leave behind. Only a real directory with it is one. */
export const isCreateStageName = (name: string): boolean => STAGE_NAME.test(name);

/** What a destination holds: stage folders left by killed creates, and the first entry that is anything else. */
export const inspectNewDestination = async (
  root: string,
): Promise<{ readonly stages: readonly string[]; readonly occupant: string | undefined }> => {
  const stages: string[] = [];
  let occupant: string | undefined;
  for (const name of (await readdir(root)).sort()) {
    const stats = isCreateStageName(name) ? await statMaybe(join(root, name)) : undefined;
    // A running create can finish and remove its stage between the listing and this look.
    if (stats === null) continue;
    if (stats?.isDirectory()) stages.push(name);
    else occupant ??= name;
  }
  return { stages, occupant };
};

export interface StagedCreateFile {
  readonly path: string;
  readonly content: Uint8Array;
  readonly mode?: number | undefined;
  /** Written owner-only, and refused with a mode that grants anyone else access. */
  readonly secret?: boolean | undefined;
}

export interface StagedCreateInput<E, R> {
  /** Canonical path of a missing or empty directory. The caller holds its app mutation lock. */
  readonly root: string;
  readonly files: readonly StagedCreateFile[];
  /** The top-level entry that marks the project as one, moved into place after every other. */
  readonly last: string;
  /** Adds more to the stage once `files` are written. */
  readonly fill?: ((stage: string) => Effect.Effect<void, E, R>) | undefined;
  readonly journalRoot: string;
  readonly privateFileAccess: PrivateFileAccess;
}

interface EntryIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

const directoryIdentity = async (path: string): Promise<EntryIdentity | undefined> => {
  try {
    const info = await lstat(path, { bigint: true });
    return info.isDirectory() ? { dev: info.dev, ino: info.ino } : undefined;
  } catch (cause) {
    if (isErrnoCode(cause, "ENOENT")) return undefined;
    throw cause;
  }
};

const isSameDirectory = async (path: string, expected: EntryIdentity): Promise<boolean> => {
  const current = await directoryIdentity(path);
  return current?.dev === expected.dev && current.ino === expected.ino;
};

/**
 * What a failure means for the user. `path` is the place in the destination it concerns: the stage is
 * gone by the time anyone reads the error.
 */
const createError = (phase: "prepare" | "commit", path: string, cause: unknown) => {
  if (cause instanceof FileIoError) return cause;
  return errnoCode(cause) === undefined
    ? toBatchError(phase, cause)
    : safeFileIoError("persist", path, cause);
};

const createIO = <A>(phase: "prepare" | "commit", path: string, action: () => Promise<A>) =>
  Effect.tryPromise({ try: action, catch: (cause) => createError(phase, path, cause) });

/** A promise outlives an interrupted fiber, so cleanup may only start once the write has ended. */
const settled = <A>(path: string, action: () => Promise<A>) =>
  createIO("prepare", path, action).pipe(Effect.uninterruptible);

const openDestination = async (root: string) => {
  try {
    await mkdir(dirname(root), { recursive: true });
    // A recursive mkdir cannot tell a directory it made from one that was there.
    const made = await mkdir(root).then(
      () => true,
      (cause: unknown) => {
        if (isErrnoCode(cause, "EEXIST")) return false;
        throw cause;
      },
    );
    const identity = await directoryIdentity(root);
    if (identity !== undefined) return { made, identity };
  } catch (cause) {
    // A file where a folder should be is a conflict, reported below. The rest is up to the filesystem.
    if (!isErrnoCode(cause, "EEXIST") && !isErrnoCode(cause, "ENOTDIR")) throw cause;
  }
  throw batchError("conflict", "prepare", { path: root });
};

const writeFiles = Effect.fnUntraced(function* (
  stage: string,
  root: string,
  files: readonly StagedCreateFile[],
  privateFileAccess: PrivateFileAccess,
) {
  const planned = yield* createIO("prepare", root, () =>
    Promise.all(
      files.map(async (file) => ({
        file,
        mode: createFileMode(file),
        ...(await resolveContainedPath({ root: stage, relativePath: file.path, allowMissingParents: true })),
      })),
    ),
  );
  const directories = new Set(planned.flatMap(({ missingParents }) => missingParents));
  yield* settled(root, () => ensureContainedDirectories(stage, [...directories]));
  yield* Effect.forEach(
    planned,
    ({ file, mode, absolutePath }) =>
      settled(join(root, file.path), async () => {
        try {
          await createCompleteTempFile({
            directory: dirname(absolutePath),
            prefix: "",
            exactName: basename(absolutePath),
            bytes: file.content,
            mode,
            ownerPrivate: file.secret === true || (mode & 0o077) === 0,
            privateFileAccess,
          });
        } catch (cause) {
          if (isErrnoCode(cause, "EEXIST")) throw batchError("path", "prepare", { path: file.path });
          if (cause instanceof PathSafetyError)
            throw new PathSafetyError(cause.kind, file.path, cause.message);
          throw cause;
        }
      }),
    { concurrency: 16 },
  );
  yield* settled(root, () => syncUniqueDirectories(planned.map(({ absolutePath }) => absolutePath)));
});

interface MovedEntry extends EntryIdentity {
  readonly how: "renamed" | "linked";
  readonly name: string;
}

/** Windows refuses to rename a file an antivirus scanner or indexer has open, and any directory around it. */
class HeldOpenError extends Error {}
const heldOpenDelaysMs = [50, 100, 200, 400, 800, 1600];

const renameNoReplace = (from: string, to: string): void => {
  // A rename replaces an empty directory on POSIX and a file on Windows, so look first.
  if (lstatSync(to, { throwIfNoEntry: false }) !== undefined)
    throw new PublishConflictError(to, "Target already exists.");
  try {
    renameSync(from, to);
  } catch (cause) {
    const failed = (...codes: readonly string[]) => codes.some((code) => isErrnoCode(cause, code));
    if (failed("EEXIST", "ENOTEMPTY", "ENOTDIR"))
      throw new PublishConflictError(to, "Target already exists.");
    throw process.platform === "win32" && failed("EPERM", "EBUSY", "EACCES") ? new HeldOpenError() : cause;
  }
};

const attempt = (action: () => void): { readonly cause: unknown } | undefined => {
  try {
    action();
    return undefined;
  } catch (cause) {
    return { cause };
  }
};

const moveEntry = (stage: string, root: string, name: string): MovedEntry => {
  const from = join(stage, name);
  const to = join(root, name);
  const stats = lstatSync(from, { bigint: true });
  const identity = { name, dev: stats.dev, ino: stats.ino };
  if (!stats.isDirectory() && !stats.isFile()) throw batchError("path", "commit", { path: to });
  // A link can never replace anything. On Windows a file held open could keep its old name too, and later
  // updates refuse a file with two names.
  if (stats.isDirectory() || process.platform === "win32") {
    renameNoReplace(from, to);
    return { how: "renamed", ...identity };
  }
  try {
    linkSync(from, to);
  } catch (cause) {
    throw linkFailure(cause, to);
  }
  // The file is in place, and its old name goes with the stage at the latest.
  attempt(() => unlinkSync(from));
  return { how: "linked", ...identity };
};

/** Settle a move that failed: wait and repeat it while Windows holds the entry, or report it. */
const retryWhileHeld = Effect.fnUntraced(function* (move: () => void, path: string, failure: unknown) {
  let cause = failure;
  for (const delay of heldOpenDelaysMs) {
    if (!(cause instanceof HeldOpenError)) break;
    yield* Effect.sleep(delay);
    const failed = attempt(move);
    if (failed === undefined) return;
    cause = failed.cause;
  }
  if (!(cause instanceof HeldOpenError)) return yield* createError("commit", path, cause);
  return yield* batchError("io", "commit", {
    path,
    detail: "Windows could not move the new files into place.",
    remediation:
      "Another program, such as an antivirus scanner or an editor, may have the new files open. Close it or wait a moment, then run the command again.",
  });
});

/**
 * Remove what killed creates left in a folder that holds nothing else, or return the entry that is. The
 * folder's lock belongs to one data root, so a create under another can still be working here. Renaming
 * its stage first makes it fail, where deleting files under it would let it move the rest into place.
 */
export const removeLeftoverStages = Effect.fnUntraced(function* (root: string) {
  const { stages, occupant } = yield* createIO("prepare", root, () => inspectNewDestination(root));
  if (occupant !== undefined) return occupant;
  for (const name of stages) {
    const leftover = join(root, freshStageName());
    const rename = () => {
      try {
        renameNoReplace(join(root, name), leftover);
      } catch (cause) {
        // Another create removed it.
        if (!isErrnoCode(cause, "ENOENT")) throw cause;
      }
    };
    const failed = attempt(rename);
    if (failed !== undefined) yield* retryWhileHeld(rename, join(root, name), failed.cause);
    yield* createIO("prepare", root, () => rm(leftover, { recursive: true, force: true }));
  }
  return undefined;
}, Effect.uninterruptible);

/** Undo the moves in reverse, and return the names that could not be taken back. */
const undoMoves = Effect.fnUntraced(function* (stage: string, root: string, moved: readonly MovedEntry[]) {
  const kept: string[] = [];
  for (const { how, name, dev, ino } of moved.toReversed()) {
    const path = join(root, name);
    const ownership = () => {
      try {
        const stats = lstatSync(path, { bigint: true, throwIfNoEntry: false });
        return stats?.dev === dev && stats.ino === ino ? "ours" : "not-ours";
      } catch {
        return "unknown";
      }
    };
    const undo = () => {
      // A Windows retry may run after another process has replaced the entry.
      if (ownership() !== "ours") return;
      if (how === "renamed") renameNoReplace(path, join(stage, name));
      else unlinkSync(path);
    };
    const failed = attempt(undo);
    if (failed !== undefined) yield* Effect.ignore(retryWhileHeld(undo, path, failed.cause));
    if (ownership() !== "not-ours") kept.push(name);
  }
  return kept;
});

const moveIntoPlace = Effect.fnUntraced(function* (stage: string, root: string, last: string) {
  const names = (yield* createIO("commit", root, () => readdir(stage))).sort();
  const ordered = [...names.filter((name) => name !== last), ...names.filter((name) => name === last)];
  const moved: MovedEntry[] = [];
  yield* Effect.gen(function* () {
    // A kill during this loop leaves part of a project, so it is synchronous: awaiting each call takes longer.
    for (const name of ordered) {
      const move = () => {
        moved.push(moveEntry(stage, root, name));
      };
      const failed = attempt(move);
      if (failed !== undefined) yield* retryWhileHeld(move, join(root, name), failed.cause);
    }
    yield* createIO("commit", root, () => syncDirectory(root));
  }).pipe(
    Effect.catch(
      Effect.fnUntraced(function* (error) {
        const kept = yield* undoMoves(stage, root, moved);
        if (kept.length === 0) return yield* error;
        const detail = error._tag === "FileIoError" ? error.message : error.detail;
        return yield* batchError("io", "commit", {
          path: error.path,
          ...(detail === undefined ? {} : { detail }),
          applied: kept,
          remediation: `Lando could not take back ${kept.join(", ")}. Move aside any files you need, then run the command again in an empty folder.`,
        });
      }),
    ),
  );
});

/**
 * Build a new project in a hidden folder inside its destination, then move its top-level entries into
 * place. Until the move, any failure or interruption leaves the destination as it was, and a killed
 * process leaves only the hidden folder, which the next create removes. The move cannot be interrupted
 * and undoes itself when an entry cannot be moved.
 */
export const createStaged = <E = never, R = never>(
  input: StagedCreateInput<E, R>,
): Effect.Effect<void, FileIoError | ManagedFileTransactionError | E, R> => {
  const { root, files, last, fill, privateFileAccess } = input;
  const recovery = makeBatchRecovery({ journalRoot: () => input.journalRoot, privateFileAccess });
  const stage = join(root, freshStageName());
  let opened: FileHandle | undefined;
  const conflict = (path: string) => batchError("conflict", "prepare", { path });
  return Effect.acquireUseRelease(
    createIO("prepare", root, () => openDestination(root)),
    Effect.fnUntraced(function* ({ identity }) {
      if ((yield* createIO("prepare", root, () => realpath(root))) !== root) return yield* conflict(root);
      const occupant = yield* removeLeftoverStages(root);
      if (occupant !== undefined) return yield* conflict(join(root, occupant));
      const stageIdentity = yield* settled(root, async () => {
        await mkdir(stage, { mode: 0o700 });
        // While it is open, no other directory can get its inode, which POSIX otherwise reuses once it is gone.
        if (process.platform !== "win32") opened = await open(stage, "r");
        return directoryIdentity(stage);
      });
      // The files of an earlier project here are gone. Left pending, its update would bring them back.
      if ((yield* recovery.pending(root)) !== null) yield* Effect.scoped(recovery.discard(root));
      const verifyFolders = createIO("commit", root, async () => {
        if (
          stageIdentity === undefined ||
          !(await isSameDirectory(root, identity)) ||
          !(await isSameDirectory(stage, stageIdentity)) ||
          (await realpath(root)) !== root
        )
          throw conflict(root);
      });
      const verifyAlone = createIO("commit", root, async () => {
        const added = (await readdir(root)).find((name) => name !== basename(stage));
        if (added !== undefined) throw conflict(join(root, added));
      });
      // A stage moved away fails in ways that say nothing about the destination, so name the cause.
      yield* writeFiles(stage, root, files, privateFileAccess).pipe(
        Effect.andThen(fill === undefined ? Effect.void : fill(stage)),
        Effect.tapError(() => verifyFolders),
      );
      yield* Effect.uninterruptible(
        verifyFolders.pipe(Effect.andThen(verifyAlone), Effect.andThen(moveIntoPlace(stage, root, last))),
      );
    }),
    ({ made, identity }, exit) =>
      Effect.promise(async () => {
        await opened?.close();
        // Best effort. After a failure, the next create removes what stays. After a move, the stage is empty,
        // or holds second names of files POSIX could not unlink.
        await rm(stage, { recursive: true, force: true }).catch(() => undefined);
        if (made && Exit.isFailure(exit) && (await isSameDirectory(root, identity).catch(() => false)))
          await rmdir(root).catch(() => undefined);
      }),
  );
};
