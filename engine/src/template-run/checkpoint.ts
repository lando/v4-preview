import { lstat, mkdir, realpath, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { captureCheckpointTree } from "@lando/git/checkpoint";
import { type AbsolutePath, appIdentityKey } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { resolveStatePath } from "@lando/state-store/paths";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { runError } from "./journal-state.ts";

const createStore = async (root: string, access: typeof PrivateFileAccessService.Service) => {
  await mkdir(root, { recursive: true, mode: 0o700 });
  if ((await lstat(root)).isSymbolicLink() || (await realpath(root)) !== root)
    throw new Error("The run directory was redirected.");
  const snapshot = join(root, "snapshot.git");
  let created = false;
  try {
    await mkdir(snapshot, { mode: 0o700 });
    created = true;
  } catch (cause) {
    if (!(cause instanceof Error && "code" in cause && cause.code === "EEXIST")) throw cause;
  }
  const info = await lstat(snapshot, { bigint: true });
  if (!info.isDirectory() || (await realpath(snapshot)) !== snapshot)
    throw new Error("The snapshot directory was redirected.");
  if (process.platform === "win32") {
    try {
      if (created) await access.enforce(snapshot, "directory");
      await access.verify(snapshot, "directory");
    } catch (cause) {
      // A failed first ACL setup must not strand an unverified, empty store.
      // Never remove a preexisting store, a renamed replacement, or any data.
      if (created && info.ino !== 0n) {
        try {
          const current = await lstat(snapshot, { bigint: true });
          if (
            current.isDirectory() &&
            current.dev === info.dev &&
            current.ino === info.ino &&
            (await realpath(snapshot)) === snapshot
          )
            await rmdir(snapshot);
        } catch {
          // Preserve the original ACL failure if ownership or emptiness cannot be verified.
        }
      }
      throw cause;
    }
  } else if (Number(info.uid) !== process.getuid?.() || (info.mode & 0o077n) !== 0n) {
    throw new Error("The snapshot directory is not owner-only.");
  }
  return snapshot;
};

/** The journal calls this only while it owns the destination lock. */
export const captureLockedTemplateCheckpoint = Effect.fnUntraced(function* (
  destination: AbsolutePath,
  managedPaths: readonly string[],
) {
  const paths = yield* PathsService;
  const access = yield* PrivateFileAccessService;
  const directory = yield* resolveStatePath(
    "userData",
    "template-runs",
    appIdentityKey("owner", destination),
    "template-checkpoint",
    paths.roots,
  );
  const attempt = (signal: AbortSignal) =>
    (async () => {
      const gitdir = await createStore(directory.file, access);
      signal.throwIfAborted();
      return await captureCheckpointTree({ root: destination, gitdir, managedPaths, signal });
    })().then(
      (value) => ({ ok: true as const, value }),
      () => ({ ok: false as const }),
    );
  return yield* Effect.acquireUseRelease(
    Effect.sync(() => {
      const cancel = new AbortController();
      return { cancel, done: attempt(cancel.signal) };
    }),
    ({ done }) =>
      Effect.promise(() => done).pipe(
        Effect.flatMap((result) =>
          result.ok
            ? Effect.succeed(result.value)
            : Effect.fail(runError(destination, "The template checkpoint could not be captured safely.")),
        ),
      ),
    ({ cancel, done }) =>
      Effect.promise(async () => {
        cancel.abort();
        await done;
      }),
  );
});
