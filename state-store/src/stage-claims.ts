import { randomUUID } from "node:crypto";
import { readdir, rename, unlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { StateStoreError, errnoCode, safeFileIoError } from "@lando/sdk/errors";
import type { StateLockOptions } from "@lando/sdk/services";
import { Effect, Scope } from "effect";
import { ADVISORY_LOCK_SUFFIX, acquireAdvisoryLockAt } from "./lock.ts";
import { validateStatePathSegments } from "./path-resolution.ts";
import type { StageDirectory } from "./stage-directory.ts";

export { type StageDirectory, existingStageDirectory, prepareStageDirectory } from "./stage-directory.ts";

const uuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const stagePattern = new RegExp(`^(.+)-${uuid}$`, "u");
export const stagePrefix = (name: string) => stagePattern.exec(name)?.[1];
/** What follows the staged name: nothing, or the suffix of the temporary file it is published from. */
const stagedSuffixPattern = new RegExp(`^(?:\\.tmp-${uuid})?$`, "u");

/**
 * A claim holds no staged bytes and sits in a directory already proven owner-only, so it skips the
 * per-file ACL check, which costs a helper round trip on Windows.
 */
const claimAccess = { enforce: async () => {}, verify: async () => {} };

interface Claim {
  readonly directory: StageDirectory;
  readonly path: string;
  readonly resource: string;
  /** Deletes a claimed directory. Without it, directories are left alone. */
  readonly removeDirectory: ((path: string) => Promise<void>) | undefined;
}

/** Delete the staged entry a claim covers and any temporary file beside it. */
const removeStaged = async ({ directory, path, removeDirectory }: Claim): Promise<void> => {
  await directory.assertCurrent();
  const staged = basename(path, ADVISORY_LOCK_SUFFIX);
  for (const entry of await readdir(directory.path, { withFileTypes: true })) {
    if (removeDirectory && entry.isDirectory() && entry.name === staged) {
      await removeDirectory(join(directory.path, entry.name));
      continue;
    }
    if (!entry.isFile() || !entry.name.startsWith(staged)) continue;
    if (!stagedSuffixPattern.test(entry.name.slice(staged.length))) continue;
    await unlink(join(directory.path, entry.name)).catch((cause: unknown) => {
      if (errnoCode(cause) !== "ENOENT") throw cause;
    });
  }
};

/**
 * Keep the claim of files that could not be deleted. A POSIX lock deletes its file on release unless
 * the path names another one by then, so this puts an unlocked claim there first. A kill before the
 * rename leaves the old claim, which also covers the replacement by its name.
 */
const keepClaim = async ({ directory, path: claimPath }: Claim): Promise<void> => {
  await directory.assertCurrent();
  const replacement = `${claimPath.slice(0, -ADVISORY_LOCK_SUFFIX.length)}.tmp-${randomUUID()}`;
  await writeFile(replacement, "", { flag: "wx", mode: 0o600 });
  await rename(replacement, claimPath);
};

const lockClaim = Effect.fnUntraced(function* (claim: Claim, options: StateLockOptions) {
  yield* Effect.tryPromise({
    try: claim.directory.assertCurrent,
    catch: (cause) =>
      new StateStoreError({
        reason: "path",
        operation: "stage",
        path: claim.directory.path,
        cause,
        remediation: "Check that the private staging directory has not moved or been replaced.",
      }),
  });
  yield* acquireAdvisoryLockAt(claim.path, "stage", {
    ...options,
    resource: `a ${claim.resource}`,
    privateFileAccess: claimAccess,
  });
});

/**
 * Hold a claim until the scope closes. The operating system drops the lock when its process dies, so
 * a claim that can be locked has no living owner, whatever process id it recorded.
 */
const holdClaim = Effect.fnUntraced(function* (claim: Claim, options: StateLockOptions) {
  let emptied = false;
  // Windows keeps a released lock file, and refuses this unlink while anyone has it open.
  if (process.platform === "win32")
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        if (emptied)
          await claim.directory
            .assertCurrent()
            .then(() => unlink(claim.path))
            .catch(() => undefined);
      }),
    );
  yield* lockClaim(claim, options);
  return {
    discard: async (): Promise<void> => {
      try {
        await removeStaged(claim);
        emptied = true;
      } catch (cause) {
        if (process.platform !== "win32") await keepClaim(claim).catch(() => undefined);
        throw cause;
      }
    },
  };
});

const removeAbandoned = Effect.fnUntraced(
  function* (claim: Claim) {
    const deleting = (remove: () => Promise<void>) =>
      Effect.tryPromise({
        try: remove,
        catch: (cause) => safeFileIoError("stage", claim.path, cause),
      });
    // A shared lock excludes the owner too, but writes nothing and never deletes the claim. Taking
    // the exclusive lock first would fail on a full disk and drop the claim of the file filling it.
    yield* lockClaim(claim, { mode: "shared", timeoutMs: 0 }).pipe(
      Effect.andThen(deleting(() => removeStaged(claim))),
      Effect.scoped,
    );
    // Only the exclusive lock may delete the claim itself.
    yield* holdClaim(claim, { timeoutMs: 0 }).pipe(
      Effect.flatMap((held) => deleting(held.discard)),
      Effect.scoped,
    );
  },
  Effect.catchIf(
    (error) => error instanceof StateStoreError && error.lockFailure === "timeout",
    () => Effect.void,
  ),
  // A promise outlives an interrupt, so finish deleting before a lock is released. Neither lock waits.
  Effect.uninterruptible,
);

/**
 * The claim exists before its file and outlives it. Never remove unclaimed files: an older
 * writer that made no claims may still be using one. Only visit names this owner can generate.
 */
export const makeStageClaims = (
  resource: string,
  accepts: (prefix: string) => boolean,
  removeDirectory?: Claim["removeDirectory"],
) => {
  const warnLeftover = (cause: unknown) =>
    Effect.logWarning(`Could not remove a leftover ${resource}.`, cause);

  const sweep = Effect.fnUntraced(function* (directory: StageDirectory) {
    const entries = yield* Effect.tryPromise({
      try: async () => {
        await directory.assertCurrent();
        return readdir(directory.path, { withFileTypes: true });
      },
      catch: (cause) =>
        new StateStoreError({
          reason: "io",
          operation: "stage",
          path: directory.path,
          cause: safeFileIoError("stage", directory.path, cause),
          remediation: "Check that the staging directory is private and accessible.",
        }),
    });
    // Give each attempt its own fiber: a caller may itself hold one of these claims.
    yield* Effect.forEach(
      entries.filter((entry) => {
        if (!entry.isFile() || !entry.name.endsWith(ADVISORY_LOCK_SUFFIX)) return false;
        const prefix = stagePrefix(basename(entry.name, ADVISORY_LOCK_SUFFIX));
        return prefix !== undefined && accepts(prefix);
      }),
      (entry) =>
        removeAbandoned({
          directory,
          path: join(directory.path, entry.name),
          resource,
          removeDirectory,
        }).pipe(Effect.catch(warnLeftover), Effect.catchDefect(warnLeftover)),
      { concurrency: 4, discard: true },
    );
  });

  const reserve = Effect.fn("StateStore.reserveStage")(function* (
    directory: StageDirectory,
    prefix: string,
  ): Effect.fn.Return<string, StateStoreError, Scope.Scope> {
    const name = `${prefix}-${randomUUID()}`;
    const invalid = () =>
      new StateStoreError({
        reason: "path",
        operation: "stage",
        path: directory.path,
        remediation: "Use a single valid staging file name in the private directory.",
      });
    if (!accepts(prefix) || prefix.includes(":") || stagePrefix(name) !== prefix) return yield* invalid();
    yield* Effect.try({
      try: () => validateStatePathSegments(directory.path, undefined, name),
      catch: invalid,
    });
    yield* sweep(directory).pipe(Effect.catch(warnLeftover));
    const path = join(directory.path, name);
    // Even a parallel caller must discard the payload before releasing its sentinel.
    const scope = yield* Scope.fork(yield* Effect.scope, "sequential");
    const claim = yield* holdClaim(
      { directory, path: `${path}${ADVISORY_LOCK_SUFFIX}`, resource, removeDirectory },
      { wait: "brief" },
    ).pipe(Effect.provideService(Scope.Scope, scope));
    yield* Scope.addFinalizer(
      scope,
      Effect.promise(() => claim.discard().catch(() => undefined)),
    );
    return path;
  });
  return { reserve, sweep };
};
