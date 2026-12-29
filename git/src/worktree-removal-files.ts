import { type BigIntStats, constants } from "node:fs";
import { lstat, open, unlink, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { annotateFailureRole } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { type AppWorktreeError, isErrnoCode } from "@lando/sdk/errors";
import type { ProcessRunner } from "@lando/sdk/services";
import { Effect, Exit } from "effect";
import { worktreeProblem } from "./worktree-repository.ts";

const localFile = ".lando.local.yml";
const openFlags = constants.O_RDONLY | (sep === "\\" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);

const sameFile = (left: BigIntStats, right: BigIntStats) =>
  left.isFile() &&
  right.isFile() &&
  left.dev === right.dev &&
  left.ino === right.ino &&
  left.size === right.size &&
  left.mtimeNs === right.mtimeNs &&
  left.ctimeNs === right.ctimeNs;

export type ManagedWorktreeLocalProof = {
  readonly file: string;
  readonly stat: BigIntStats;
  readonly digest: string;
};

export const worktreeFilesDirty = (path: string) =>
  worktreeProblem(path, {
    reason: "dirty",
    message: "The worktree contains modified, untracked, or ignored files that would be lost.",
    remediation: "Preserve or review the files before retrying, or pass --force to discard them.",
  });

const readLocalSnapshot = (path: string) =>
  Effect.tryPromise(async () => {
    const file = join(path, localFile);
    const named = await lstat(file, { bigint: true });
    if (!named.isFile()) return undefined;
    const handle = await open(file, openFlags);
    try {
      const stat = await handle.stat({ bigint: true });
      if (!sameFile(named, stat)) return undefined;
      const bytes = await handle.readFile();
      if (!sameFile(stat, await lstat(file, { bigint: true }))) return undefined;
      const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      return {
        bytes,
        content,
        proof: { file, stat, digest: sha256Hex(bytes) } satisfies ManagedWorktreeLocalProof,
      };
    } finally {
      await handle.close();
    }
  }).pipe(Effect.catch(() => Effect.succeed(undefined)));

/** Return the exact file snapshot the caller must authenticate as a generated override. */
export const readWorktreeLocalForRemoval = (path: string) =>
  readLocalSnapshot(path).pipe(
    Effect.map((snapshot) => snapshot && { content: snapshot.content, proof: snapshot.proof }),
  );

export const requireRemovableFiles = Effect.fnUntraced(function* (
  path: string,
  status: string,
  managedLocal: ManagedWorktreeLocalProof | undefined,
) {
  if (status === "") return undefined;
  const dirty = worktreeFilesDirty(path);
  // No tracked state, other names, or additional status records can use the exception.
  if (managedLocal === undefined || (status !== `?? ${localFile}\0` && status !== `!! ${localFile}\0`))
    return yield* dirty;
  const { file, stat } = managedLocal;
  const verify = Effect.gen(function* () {
    const current = yield* readLocalSnapshot(path);
    if (
      current === undefined ||
      current.proof.file !== file ||
      !sameFile(stat, current.proof.stat) ||
      current.proof.digest !== managedLocal.digest
    )
      return yield* dirty;
    return current;
  });
  yield* verify;
  return verify;
});

type LocalRemoval = {
  readonly path: string;
  readonly gitDir: string;
  readonly verify: NonNullable<Effect.Success<ReturnType<typeof requireRemovableFiles>>>;
  readonly sameCheckout: Effect.Effect<boolean, AppWorktreeError, ProcessRunner>;
};

export const withTemporaryLocalRemoval = <A>(
  { path, gitDir, verify, sameCheckout }: LocalRemoval,
  remove: Effect.Effect<A, AppWorktreeError>,
) => {
  const pointer = join(path, ".git");
  const checkoutFiles = async () => ({
    directory: await lstat(path, { bigint: true }),
    gitDir: await lstat(gitDir, { bigint: true }),
    pointer: await lstat(pointer, { bigint: true }),
  });
  const sameDirectory = (before: BigIntStats, after: BigIntStats) =>
    before.isDirectory() && after.isDirectory() && before.dev === after.dev && before.ino === after.ino;
  const acquire = Effect.gen(function* () {
    const dirty = worktreeFilesDirty(path);
    const stat = yield* Effect.tryPromise({ try: checkoutFiles, catch: () => dirty });
    if (!stat.directory.isDirectory() || !stat.gitDir.isDirectory() || !stat.pointer.isFile())
      return yield* dirty;
    const { bytes, proof } = yield* verify;
    yield* Effect.tryPromise({ try: () => unlink(proof.file), catch: () => dirty });
    return { stat, bytes, proof };
  });

  // Git refuses untracked files. Making this name ignored would also exempt a
  // replacement at that path from Git's own check.
  return Effect.acquireUseRelease(
    acquire,
    () => remove,
    ({ stat, bytes, proof }, exit) => {
      if (Exit.isSuccess(exit)) return Effect.void;
      return Effect.gen(function* () {
        const restoreFailed = worktreeProblem(path, {
          reason: "local-restore-failed",
          message: "Could not safely restore the managed local override after Git worktree removal failed.",
          remediation: "Verify the checkout and inspect .lando.local.yml before recovering the override.",
        });
        const verified = yield* sameCheckout.pipe(Effect.catch(() => Effect.succeed(false)));
        yield* Effect.tryPromise({
          try: async () => {
            const statIfPresent = (file: string) =>
              lstat(file, { bigint: true }).catch((cause: unknown) => {
                if (isErrnoCode(cause, "ENOENT")) return undefined;
                throw cause;
              });
            const directory = await statIfPresent(path);
            if (directory === undefined || !sameDirectory(stat.directory, directory)) return;
            if ((await statIfPresent(proof.file)) !== undefined) return;
            if (!verified) throw restoreFailed;

            const current = await checkoutFiles();
            if (
              !sameDirectory(stat.directory, current.directory) ||
              !sameDirectory(stat.gitDir, current.gitDir) ||
              !sameFile(stat.pointer, current.pointer)
            )
              throw restoreFailed;
            try {
              await writeFile(proof.file, bytes, { flag: "wx", mode: Number(proof.stat.mode & 0o644n) });
            } catch (cause) {
              if (!isErrnoCode(cause, "EEXIST")) throw cause;
            }
          },
          catch: () => restoreFailed,
        });
      }).pipe(Effect.catchCause((cause) => Effect.failCause(annotateFailureRole(cause, "cleanup"))));
    },
  );
};
