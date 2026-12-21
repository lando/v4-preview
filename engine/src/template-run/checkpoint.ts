import { lstat, mkdir, realpath, rmdir } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import {
  captureCheckpointTree,
  inspectCheckpointRecovery,
  readCheckpointContents,
  readCheckpointManifest,
} from "@lando/git/checkpoint";
import { isPathWithin } from "@lando/paths";
import { TemplateRunStateError } from "@lando/sdk/errors";
import type { AbsolutePath } from "@lando/sdk/schema";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { type Checkpoint, runError } from "./journal-state.ts";

const snapshotPath = (runRoot: string) => join(runRoot, "snapshot.git");

const checkedDirectory = async (path: string) => {
  const info = await lstat(path, { bigint: true });
  if (!info.isDirectory() || (await realpath(path)) !== path)
    throw new Error("The checkpoint directory was redirected.");
  return info;
};

const verifyAccess = async (
  snapshot: string,
  info: Awaited<ReturnType<typeof checkedDirectory>>,
  access: typeof PrivateFileAccessService.Service,
) => {
  if (process.platform === "win32") await access.verify(snapshot, "directory");
  else if (Number(info.uid) !== process.getuid?.() || (info.mode & 0o077n) !== 0n)
    throw new Error("The snapshot directory is not owner-only.");
};

const createStore = async (root: string, access: typeof PrivateFileAccessService.Service) => {
  await mkdir(root, { recursive: true, mode: 0o700 });
  await checkedDirectory(root);
  const snapshot = snapshotPath(root);
  let created = false;
  try {
    await mkdir(snapshot, { mode: 0o700 });
    created = true;
  } catch (cause) {
    if (!(cause instanceof Error && "code" in cause && cause.code === "EEXIST")) throw cause;
  }
  const info = await checkedDirectory(snapshot);
  try {
    if (created && process.platform === "win32") await access.enforce(snapshot, "directory");
    await verifyAccess(snapshot, info, access);
  } catch (cause) {
    // A failed first ACL setup must not strand an unverified, empty store.
    // Never remove a preexisting store, a renamed replacement, or any data.
    if (process.platform === "win32" && created && info.ino !== 0n) {
      try {
        const current = await checkedDirectory(snapshot);
        if (current.dev === info.dev && current.ino === info.ino) await rmdir(snapshot);
      } catch {
        // Preserve the original ACL failure if ownership or emptiness cannot be verified.
      }
    }
    throw cause;
  }
  return snapshot;
};

// Wait for the filesystem work to settle even on interruption, before the caller
// releases its journal session and destination lock.
const checkpointOperation = <A>(
  attempt: (signal: AbortSignal) => Promise<A>,
  error: () => TemplateRunStateError,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const cancel = new AbortController();
      const done = attempt(cancel.signal).then(
        (value) => ({ ok: true as const, value }),
        () => ({ ok: false as const }),
      );
      return { cancel, done };
    }),
    ({ done }) =>
      Effect.promise(() => done).pipe(
        Effect.flatMap((result) => (result.ok ? Effect.succeed(result.value) : Effect.fail(error()))),
      ),
    ({ cancel, done }) =>
      Effect.promise(async () => {
        cancel.abort();
        await done;
      }),
  );

export const captureLockedTemplateCheckpoint = Effect.fnUntraced(function* (
  destination: AbsolutePath,
  journalPath: AbsolutePath,
  managedPaths: readonly string[],
  selectedFiles?: readonly string[],
  selectedEmptyDirectories?: readonly string[],
) {
  const access = yield* PrivateFileAccessService;
  return yield* checkpointOperation(
    async (signal) => {
      const runRoot = dirname(journalPath);
      if (isPathWithin(destination, runRoot) || isPathWithin(runRoot, destination))
        throw new Error("Checkpoint storage must be outside the destination.");
      if (selectedFiles !== undefined) {
        if (
          process.platform === "win32" ||
          destination.split(sep).some((part) => part.toLowerCase() === ".git")
        )
          throw new Error("Selected capture requires a POSIX project directory outside Git metadata.");
        const parent = dirname(runRoot);
        await mkdir(parent, { recursive: true, mode: 0o700 });
        await checkedDirectory(parent);
        await mkdir(runRoot, { mode: 0o700 });
      }
      const gitdir = await createStore(runRoot, access);
      signal.throwIfAborted();
      return await captureCheckpointTree({
        root: destination,
        gitdir,
        managedPaths,
        signal,
        ...(selectedFiles === undefined
          ? {}
          : {
              selectedFiles,
              ...(selectedEmptyDirectories === undefined ? {} : { selectedEmptyDirectories }),
            }),
      });
    },
    () =>
      selectedFiles === undefined
        ? runError(destination, "The template checkpoint could not be captured safely.")
        : new TemplateRunStateError({
            destination,
            message: "The approved files could not be captured safely.",
            remediation:
              "Check that the files exist, are ordinary and unignored, and that this destination has no retained snapshot.",
          }),
  );
});

const verifiedSnapshotDirectory = async (
  destination: AbsolutePath,
  journalPath: AbsolutePath,
  access: typeof PrivateFileAccessService.Service,
) => {
  const runRoot = dirname(journalPath);
  const gitdir = snapshotPath(runRoot);
  if (isPathWithin(destination, runRoot) || isPathWithin(runRoot, destination))
    throw new Error("The retained checkpoint is not outside the destination.");
  await checkedDirectory(runRoot);
  const info = await checkedDirectory(gitdir);
  await verifyAccess(gitdir, info, access);
  return gitdir;
};

const checkpointReadError = (destination: AbsolutePath) =>
  new TemplateRunStateError({
    destination,
    message: "The retained template checkpoint could not be read safely.",
    remediation:
      "Preserve the destination, journal and snapshot. Check the retained snapshot and its access.",
  });

export const listLockedTemplateCheckpoint = Effect.fnUntraced(function* (
  destination: AbsolutePath,
  journalPath: AbsolutePath,
  checkpoint: Checkpoint,
) {
  const access = yield* PrivateFileAccessService;
  return yield* checkpointOperation(
    async (signal) => {
      const gitdir = await verifiedSnapshotDirectory(destination, journalPath, access);
      const entries = await readCheckpointManifest({ root: destination, gitdir, checkpoint, signal });
      return entries.map(({ kind, path, mode }) => ({ kind, path, mode }));
    },
    () => checkpointReadError(destination),
  );
});

export const readLockedTemplateCheckpoint = Effect.fnUntraced(function* (
  destination: AbsolutePath,
  journalPath: AbsolutePath,
  checkpoint: Checkpoint,
) {
  const access = yield* PrivateFileAccessService;
  return yield* checkpointOperation(
    async (signal) => {
      const gitdir = await verifiedSnapshotDirectory(destination, journalPath, access);
      signal.throwIfAborted();
      return await inspectCheckpointRecovery({ root: destination, gitdir, checkpoint, signal });
    },
    () => checkpointReadError(destination),
  );
});

export const readLockedExportCheckpoint = Effect.fnUntraced(function* (
  destination: AbsolutePath,
  journalPath: AbsolutePath,
  checkpoint: Checkpoint,
) {
  const access = yield* PrivateFileAccessService;
  return yield* checkpointOperation(
    async (signal) => {
      const gitdir = await verifiedSnapshotDirectory(destination, journalPath, access);
      return await readCheckpointContents({ root: destination, gitdir, checkpoint, signal });
    },
    () => checkpointReadError(destination),
  );
});
