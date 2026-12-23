import { randomUUID } from "node:crypto";
import { readdir, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { mapFailures } from "@lando/sdk/command-result";
import { DataTransferError, StateStoreError, errnoCode, safeFileIoError } from "@lando/sdk/errors";
import type { StateLockOptions } from "@lando/sdk/services";
import { ADVISORY_LOCK_SUFFIX, acquireAdvisoryLockAt } from "@lando/state-store/lock";
import { Effect, type Scope } from "effect";

const uuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const claimPattern = new RegExp(`^\\.lando-stage-.+-${uuid}\\.lck$`, "u");
/** What follows the staged name: nothing, or the suffix of the temporary file it is published from. */
const stagedSuffixPattern = new RegExp(`^(?:\\.tmp-${uuid})?$`, "u");

/**
 * A claim holds no staged bytes and sits in a directory already proven owner-only, so it skips the
 * per-file ACL check, which costs a helper round trip on Windows.
 */
const claimAccess = { enforce: async () => {}, verify: async () => {} };

/** Delete the staged file a claim covers and any temporary file beside it. */
const removeStagedFiles = async (claimPath: string): Promise<void> => {
  const directory = dirname(claimPath);
  const staged = basename(claimPath, ADVISORY_LOCK_SUFFIX);
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.startsWith(staged)) continue;
    if (!stagedSuffixPattern.test(entry.name.slice(staged.length))) continue;
    await unlink(join(directory, entry.name)).catch((cause: unknown) => {
      if (errnoCode(cause) !== "ENOENT") throw cause;
    });
  }
};

/**
 * Keep the claim of files that could not be deleted. A POSIX lock deletes its file on release unless
 * the path names another one by then, so this puts an unlocked claim there first. A kill before the
 * rename leaves the old claim, which also covers the replacement by its name.
 */
const keepClaim = async (claimPath: string): Promise<void> => {
  const replacement = `${claimPath.slice(0, -ADVISORY_LOCK_SUFFIX.length)}.tmp-${randomUUID()}`;
  await writeFile(replacement, "", { flag: "wx", mode: 0o600 });
  await rename(replacement, claimPath);
};

const lockClaim = (claimPath: string, options: StateLockOptions) =>
  acquireAdvisoryLockAt(claimPath, "stage", {
    ...options,
    resource: "a transfer staging file",
    privateFileAccess: claimAccess,
  });

/**
 * Hold a claim until the scope closes. The operating system drops the lock when its process dies, so
 * a claim that can be locked has no living owner, whatever process id it recorded.
 */
const holdClaim = Effect.fnUntraced(function* (claimPath: string, options: StateLockOptions) {
  let emptied = false;
  // Windows keeps a released lock file, and refuses this unlink while anyone has it open.
  if (process.platform === "win32")
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        if (emptied) await unlink(claimPath).catch(() => undefined);
      }),
    );
  yield* lockClaim(claimPath, options);
  return {
    discard: async (): Promise<void> => {
      try {
        await removeStagedFiles(claimPath);
        emptied = true;
      } catch (cause) {
        if (process.platform !== "win32") await keepClaim(claimPath).catch(() => undefined);
        throw cause;
      }
    },
  };
});

const removeAbandoned = Effect.fnUntraced(
  function* (claimPath: string) {
    const deleting = (remove: () => Promise<void>) =>
      Effect.tryPromise({
        try: remove,
        catch: (cause) => safeFileIoError("stage", claimPath, cause),
      });
    // A shared lock excludes the owner too, but writes nothing and never deletes the claim. Taking
    // the exclusive lock first would fail on a full disk and drop the claim of the file filling it.
    yield* lockClaim(claimPath, { mode: "shared", timeoutMs: 0 }).pipe(
      Effect.andThen(deleting(() => removeStagedFiles(claimPath))),
      Effect.scoped,
    );
    // Only the exclusive lock may delete the claim itself.
    yield* holdClaim(claimPath, { timeoutMs: 0 }).pipe(
      Effect.flatMap((claim) => deleting(claim.discard)),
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

const warnLeftover = (cause: unknown) =>
  Effect.logWarning("Could not remove a leftover transfer staging file.", cause);

const removeAbandonedStages = Effect.fnUntraced(function* (directory: string) {
  const entries = yield* Effect.tryPromise({
    try: () => readdir(directory, { withFileTypes: true }),
    catch: (cause) => safeFileIoError("stage", directory, cause),
  });
  // Concurrency gives each claim its own fiber. This fiber may already hold one, for a transfer it
  // prepared earlier, and the lock treats a second attempt from the holding fiber as a deadlock.
  yield* Effect.forEach(
    entries.filter((entry) => entry.isFile() && claimPattern.test(entry.name)),
    (entry) =>
      removeAbandoned(join(directory, entry.name)).pipe(
        Effect.catch(warnLeftover),
        Effect.catchDefect(warnLeftover),
      ),
    { concurrency: 4, discard: true },
  );
});

/**
 * Reserve a file name in the owner-only staging directory until the scope closes, then delete what
 * was staged there. First deletes what killed processes left behind.
 *
 * The claim exists before its file and outlives it, so a staged file without one was written by a
 * Lando version that made no claims. That version may still be using it, so it is never deleted.
 */
export const claimStagePath = Effect.fn("DataMover.claimStagePath")(function* (
  directory: string,
  prefix: string,
): Effect.fn.Return<string, DataTransferError, Scope.Scope> {
  yield* removeAbandonedStages(directory).pipe(Effect.catch(warnLeftover));
  const path = join(directory, `.lando-stage-${prefix}-${randomUUID()}`);
  const claim = yield* holdClaim(`${path}${ADVISORY_LOCK_SUFFIX}`, { wait: "brief" }).pipe(
    mapFailures((error) => {
      const cause =
        errnoCode(error.cause) === undefined ? error : safeFileIoError("stage", path, error.cause);
      return new DataTransferError({
        operation: "stage",
        toEndpoint: "hostPath",
        message: "Failed to reserve a transfer staging file.",
        cause,
        remediation: cause.remediation,
      });
    }),
  );
  yield* Effect.addFinalizer(() => Effect.promise(() => claim.discard().catch(() => undefined)));
  return path;
});
