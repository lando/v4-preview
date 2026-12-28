import { constants } from "node:fs";
import { type FileHandle, lstat, open, realpath } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { locateOpened } from "@lando/data-mover/host-file";
import { isErrnoCode } from "@lando/sdk/errors";

/** Preserve normal missing in-project bind sources while refusing ambiguous dangling links. */
export const physicalBind = async (source: string): Promise<string> => {
  let candidate = source;
  while (true) {
    try {
      const observed = await lstat(candidate);
      if (candidate !== source && !observed.isDirectory() && !observed.isSymbolicLink())
        throw new Error("The nearest bind ancestor is not a directory.");
      return resolve(await realpath(candidate), relative(candidate, source));
    } catch (error) {
      if (!isErrnoCode(error, "ENOENT")) throw error;
      // An existing symlink whose target is absent cannot prove containment.
      const dangling = await lstat(candidate).catch((cause: unknown) => {
        if (!isErrnoCode(cause, "ENOENT")) throw cause;
        return undefined;
      });
      if (dangling !== undefined) throw error;
      const parent = dirname(candidate);
      if (parent === candidate) throw error;
      candidate = parent;
    }
  }
};

const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);

const readUpTo = async (handle: FileHandle, limit: number) => {
  const bytes = new Uint8Array(limit);
  let length = 0;
  while (length < limit) {
    const { bytesRead } = await handle.read(bytes, length, limit - length, length);
    if (bytesRead === 0) break;
    length += bytesRead;
  }
  return bytes.slice(0, length);
};

/** All that a writer puts into a named pipe. Until it opens the pipe, a read finds nothing. */
const readPipe = async (handle: FileHandle, signal: AbortSignal) => {
  const buffer = new Uint8Array(64 * 1024);
  const chunks: Uint8Array[] = [];
  while (true) {
    signal.throwIfAborted();
    const bytesRead = await handle.read(buffer, 0, buffer.length, null).then(
      (read) => read.bytesRead,
      (error: unknown) => {
        if (!isErrnoCode(error, "EAGAIN")) throw error;
        return undefined;
      },
    );
    if (bytesRead === 0 && chunks.length > 0) return new Uint8Array(await new Blob(chunks).arrayBuffer());
    if (bytesRead === undefined || bytesRead === 0) await Bun.sleep(5);
    else chunks.push(buffer.slice(0, bytesRead));
  }
};

/**
 * The bytes of a regular host file and where that file really is, unless `admits` refuses its place. Reads
 * one byte past `limit`, so that a caller notices a larger file. With `pipe`, a named pipe counts as a file,
 * because password managers offer an env file as one. The read calls `opened`, then waits for a writer until
 * the signal.
 */
export const readHostFile = async (
  path: string,
  {
    limit,
    admits = () => true,
    pipe,
  }: {
    readonly limit?: number;
    readonly admits?: (location: string) => boolean;
    readonly pipe?: { readonly opened: () => void; readonly signal: AbortSignal };
  } = {},
) => {
  const physical = await physicalBind(path);
  if (!admits(physical)) return { kind: "refused" } as const;
  const handle = await open(physical, OPEN_FLAGS);
  try {
    // A container that can write the project could swap a folder for a link between the check and the open.
    const { location, replaced } = await locateOpened({ handle, path: physical });
    if (replaced || !admits(location)) return { kind: "refused" } as const;
    const opened = await handle.stat();
    if (pipe !== undefined && opened.isFIFO()) {
      pipe.opened();
      return { kind: "content", content: await readPipe(handle, pipe.signal), location, pipe: true } as const;
    }
    if (!opened.isFile()) return { kind: "not-a-file" } as const;
    const content = await (limit === undefined ? handle.readFile() : readUpTo(handle, limit + 1));
    return { kind: "content", content, location } as const;
  } finally {
    await handle.close();
  }
};
