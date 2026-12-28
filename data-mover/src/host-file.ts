import { constants } from "node:fs";
import { type FileHandle, lstat, mkdir, open, readlink, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isPathWithin } from "@lando/paths";
import { DataTransferError, FileIoError, isErrnoCode, safeFileIoError } from "@lando/sdk/errors";
import {
  VerifiedStreamError,
  type VerifiedStreamResult,
  mapVerifiedStreamFailures,
  persistVerifiedStream,
} from "@lando/sdk/verified-stream";
import { Context, Effect, Schema, type Scope, type Stream } from "effect";
import { replacedAccessWrite } from "./staged-stream.ts";

/** The files a caller that did not choose the path itself, such as a project event step, may read or write. */
export interface HostFileScope {
  /** The project. Every file really inside it can be read or written. */
  readonly root: string;
  /** Canonical path of the one file outside the project that was approved. */
  readonly approved?: string;
}

/** Unset for a command a person runs, which can read or write any file they name. */
export const HostFileScope = Context.Reference<HostFileScope | undefined>("@lando/data-mover/HostFileScope", {
  defaultValue: () => undefined,
});

const CHUNK_BYTES = 256 * 1024;

const refuseRead = (path: string, location: string) =>
  new DataTransferError({
    message:
      location === path
        ? `${path} was replaced while Lando opened it, so Lando did not read it.`
        : `${path} now leads to ${location}, which this project has no approval to read.`,
    fromEndpoint: "hostPath",
    operation: "read",
    remediation:
      "Check what changed the file or a link on its path, then run the command again. Lando asks for approval when the path leads outside the project.",
  });

const refuseWrite = (path: string, location: string) =>
  new DataTransferError({
    message:
      location === path
        ? `${path} was replaced while Lando opened it, so Lando did not write it.`
        : `${path} now leads to ${location}, which this project has no approval to write.`,
    toEndpoint: "hostPath",
    operation: "persist",
    remediation:
      "Check what changed a link on its path, then run the command again. Lando asks for approval when the path leads outside the project.",
  });

const requireCovered = async (
  location: string,
  { root, approved }: HostFileScope,
  refuse: (location?: string) => DataTransferError,
) => {
  if (location !== approved && !isPathWithin(await realpath(root), location)) throw refuse(location);
};

/**
 * The real path of what an open file or folder holds, not of the path it was opened by: whoever can
 * write the project can swap a link between any two lookups of a path. Linux names what a descriptor
 * holds. Elsewhere the path is resolved again and has to lead to the same place. `replaced` means
 * something else is at that location by now.
 */
export const locateOpened = async ({
  handle,
  path,
}: {
  readonly handle: FileHandle;
  readonly path: string;
}): Promise<{ readonly location: string; readonly replaced: boolean }> => {
  const location =
    process.platform === "linux" ? await readlink(`/proc/self/fd/${handle.fd}`) : await realpath(path);
  const [held, found] = await Promise.all([
    handle.stat({ bigint: true }),
    // Not `stat`: `location` holds no links, so one there now was swapped in after the lookup.
    lstat(location, { bigint: true }).catch(() => undefined),
  ]);
  return { location, replaced: held.dev !== found?.dev || held.ino !== found.ino };
};

/** `judged` turns the location of an open file or folder into the one the scope has to cover. */
const requireInScope = async (
  opened: { readonly handle: FileHandle; readonly path: string },
  scope: HostFileScope,
  refuse: (location?: string) => DataTransferError,
  judged = (location: string) => location,
) => {
  const { location, replaced } = await locateOpened(opened);
  await requireCovered(judged(location), scope, refuse);
  if (replaced) throw refuse();
};

/**
 * Opens a host file and streams its bytes from that one descriptor, after checking it against the
 * scope. The caller's scope closes the file.
 */
export const openHostFile = Effect.fn("DataMover.openHostFile")(function* (path: string) {
  const fileScope = yield* HostFileScope;
  let reading = false;
  const file = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: async (signal) => {
        const handle = await open(path, "r");
        if (signal.aborted) await handle.close();
        return handle;
      },
      catch: (cause) => cause,
    }),
    (handle) =>
      Effect.promise(async () => {
        const closed = handle.close().catch(() => undefined);
        // Closing waits for a read in progress, and a named pipe can keep one waiting forever.
        if (!reading) await closed;
      }),
    // Opening a named pipe waits for its writer.
    { interruptible: true },
  );
  if (fileScope !== undefined)
    yield* Effect.tryPromise({
      try: () =>
        requireInScope({ handle: file, path }, fileScope, (location = path) => refuseRead(path, location)),
      catch: (cause) => (isTransferError(cause) ? cause : refuseRead(path, path)),
    });
  return new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      reading = true;
      const { bytesRead, buffer } = await file
        .read(new Uint8Array(CHUNK_BYTES), 0, CHUNK_BYTES, null)
        .finally(() => {
          reading = false;
        });
      if (bytesRead === 0) controller.close();
      else controller.enqueue(buffer.subarray(0, bytesRead));
    },
  });
});

/** Linux addresses the entries of the folder a descriptor holds, wherever its path leads by now. */
const heldEntry = (folder: FileHandle, name: string) => `/proc/self/fd/${folder.fd}/${name}`;

/**
 * Opens the folder `path` once `entry` in it is in scope, creating the missing folders on the way. Each one
 * is created inside its verified parent, so a swapped link cannot create folders outside the scope either.
 */
const openScopedFolder = async (
  path: string,
  entry: string,
  scope: HostFileScope,
  refuse: (location?: string) => DataTransferError,
): Promise<FileHandle> => {
  const flags = constants.O_RDONLY | constants.O_DIRECTORY;
  const existing = await open(path, flags).catch((cause: unknown) => {
    if (isErrnoCode(cause, "ENOENT") && dirname(path) !== path) return undefined;
    throw cause;
  });
  if (existing === undefined) {
    const parent = await openScopedFolder(dirname(path), join(basename(path), entry), scope, refuse);
    try {
      const created = heldEntry(parent, basename(path));
      await mkdir(created, { mode: 0o755 }).catch((cause: unknown) => {
        if (!isErrnoCode(cause, "EEXIST")) throw cause;
      });
      return await open(created, flags | constants.O_NOFOLLOW);
    } finally {
      await parent.close();
    }
  }
  try {
    await requireInScope({ handle: existing, path }, scope, refuse, (location) => join(location, entry));
    return existing;
  } catch (cause) {
    await existing.close();
    throw cause;
  }
};

/**
 * The real path of the folder `path`, with the same check before each missing folder is created. For hosts
 * that cannot address files through an open folder.
 */
const resolveScopedFolder = async (
  path: string,
  entry: string,
  scope: HostFileScope,
  refuse: (location?: string) => DataTransferError,
): Promise<string> => {
  const existing = await realpath(path).catch((cause: unknown) => {
    if (isErrnoCode(cause, "ENOENT") && dirname(path) !== path) return undefined;
    throw cause;
  });
  if (existing !== undefined) {
    await requireCovered(join(existing, entry), scope, refuse);
    return existing;
  }
  const parent = await resolveScopedFolder(dirname(path), join(basename(path), entry), scope, refuse);
  const created = join(parent, basename(path));
  await mkdir(created, { mode: 0o755 }).catch((cause: unknown) => {
    if (!isErrnoCode(cause, "EEXIST")) throw cause;
  });
  // A link may have appeared there instead.
  const real = await realpath(created);
  await requireCovered(join(real, entry), scope, refuse);
  return real;
};

/**
 * Streams `body` into the host file at `path` and replaces the file atomically. A replaced file keeps its
 * access; a new one gets `mode`. The scope is checked before the first byte of `body` is read.
 *
 * On Linux, everything after that check goes through the open folder, so swapping a link on the path
 * cannot redirect it. Elsewhere, Lando writes to the folder's real path and also checks the open temporary
 * file. After a later swap, no file has its random name where the path leads, so the final rename fails.
 */
export const writeHostFile = Effect.fn("DataMover.writeHostFile")(function* <E, R>(input: {
  readonly path: string;
  readonly body: Stream.Stream<Uint8Array, E, R>;
  readonly mode?: number;
}): Effect.fn.Return<VerifiedStreamResult, E | DataTransferError | VerifiedStreamError, R | Scope.Scope> {
  const { path, body, mode } = input;
  const scope = yield* HostFileScope;
  const refuse = (location = path) => refuseWrite(path, location);
  const openFailure = (cause: unknown) =>
    isTransferError(cause)
      ? cause
      : new VerifiedStreamError({
          reason: "persist",
          message: "Failed to open the destination directory.",
          cause: safeFileIoError("persist", path, cause),
        });
  const locate = Effect.fnUntraced(function* (scope: HostFileScope) {
    if (process.platform !== "linux")
      return join(
        yield* Effect.tryPromise({
          try: () => resolveScopedFolder(dirname(path), basename(path), scope, refuse),
          catch: openFailure,
        }),
        basename(path),
      );
    const folder = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => openScopedFolder(dirname(path), basename(path), scope, refuse),
        catch: openFailure,
      }),
      (handle) => Effect.promise(() => handle.close().catch(() => undefined)),
    );
    return heldEntry(folder, basename(path));
  });
  const destination = scope === undefined ? path : yield* locate(scope);
  let refused: DataTransferError | undefined;
  return yield* Effect.gen(function* () {
    const access = yield* replacedAccessWrite(destination);
    return yield* persistVerifiedStream({
      body,
      destinationPath: destination,
      ...(mode === undefined ? {} : { mode }),
      ...access,
      beforeWrite: async (temporary, handle) => {
        try {
          if (scope !== undefined && process.platform !== "linux")
            await requireInScope({ handle, path: temporary }, scope, refuse, (location) =>
              join(dirname(location), basename(path)),
            );
          await access.beforeWrite?.(temporary, handle);
        } catch (cause) {
          if (isTransferError(cause)) refused = cause;
          throw safeFileIoError("persist", path, cause);
        }
      },
    });
  }).pipe(
    mapVerifiedStreamFailures((error) => {
      if (refused !== undefined) return refused;
      if (destination === path || !(error.cause instanceof FileIoError)) return error;
      // Name the path the caller knows, not the one Lando wrote through.
      return new VerifiedStreamError({
        reason: error.reason,
        message: error.message,
        cause: safeFileIoError("persist", path, error.cause, error.cause.reason),
      });
    }),
  );
});

const isTransferError = Schema.is(DataTransferError);
