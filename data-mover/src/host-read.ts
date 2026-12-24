import { type FileHandle, lstat, open, readlink, realpath } from "node:fs/promises";
import { isPathWithin } from "@lando/paths";
import { DataTransferError } from "@lando/sdk/errors";
import { Context, Effect, Schema } from "effect";

/** The files a caller that did not choose the path itself, such as a project event step, may read. */
export interface HostReadScope {
  /** The project. Every file really inside it can be read. */
  readonly root: string;
  /** Canonical path of the one file outside the project that was approved. */
  readonly approved?: string;
}

/** Unset for a command a person runs, which can read any file they name. */
export const HostReadScope = Context.Reference<HostReadScope | undefined>("@lando/data-mover/HostReadScope", {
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

/**
 * Judges the open file, not the path: whoever can write the project can swap a link between any two
 * lookups of it. Linux names the file a descriptor holds. Elsewhere the path is resolved again and has to
 * lead to the same file.
 */
const requireInScope = async (file: FileHandle, path: string, { root, approved }: HostReadScope) => {
  const location =
    process.platform === "linux" ? await readlink(`/proc/self/fd/${file.fd}`) : await realpath(path);
  if (location !== approved && !isPathWithin(await realpath(root), location))
    throw refuseRead(path, location);
  const [opened, found] = await Promise.all([
    file.stat({ bigint: true }),
    // Not `stat`: `location` holds no links, so one there now was swapped in after the lookup.
    lstat(location, { bigint: true }).catch(() => undefined),
  ]);
  if (opened.dev !== found?.dev || opened.ino !== found.ino) throw refuseRead(path, path);
};

/**
 * Opens a host file and streams its bytes from that one descriptor, after checking it against the read
 * scope. The caller's scope closes the file.
 */
export const openHostFile = Effect.fn("DataMover.openHostFile")(function* (path: string) {
  const readScope = yield* HostReadScope;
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
  if (readScope !== undefined)
    yield* Effect.tryPromise({
      try: () => requireInScope(file, path, readScope),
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

const isTransferError = Schema.is(DataTransferError);
