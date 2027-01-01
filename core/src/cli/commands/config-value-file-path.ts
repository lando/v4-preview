import { constants, fstatSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { CommandInputValidationError, errnoCode, isErrnoCode } from "@lando/sdk/errors";
import {
  READ_LIMIT,
  decodeValueBytes,
  inputError,
  tooLargeError,
  unreadableError,
} from "./config-value-file-bytes";

interface FileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

const stdinIdentity = (): FileIdentity | undefined => {
  try {
    const stats = fstatSync(0, { bigint: true });
    // A named regular file must open independently of the inherited stdin offset.
    return stats.isFile() || stats.ino === 0n ? undefined : stats;
  } catch (cause) {
    if (errnoCode(cause) === undefined) throw cause;
    return undefined;
  }
};

const isStdin = (stats: FileIdentity, stdin: FileIdentity | undefined): boolean =>
  stdin !== undefined && stats.dev === stdin.dev && stats.ino === stdin.ino;

const directoryError = (command: string, file: string): CommandInputValidationError =>
  inputError(
    command,
    "directory",
    `The value file ${file} is a directory.`,
    "Pass a file containing the value, or - to read stdin.",
  );

const openError = (command: string, file: string, cause: unknown): CommandInputValidationError => {
  switch (errnoCode(cause)) {
    case "ENOENT":
    case "ENOTDIR":
      return inputError(
        command,
        "missing",
        `The value file ${file} does not exist.`,
        "Check the --value-file path, then retry.",
      );
    case "EISDIR":
      return directoryError(command, file);
    default:
      return unreadableError(command, file);
  }
};

interface ValueFileStat extends FileIdentity {
  readonly isFIFO: () => boolean;
  readonly isDirectory: () => boolean;
}

interface ValueFileHandle {
  readonly read: (
    buffer: Buffer,
    offset: number,
    length: number,
    position: null,
  ) => Promise<{ readonly bytesRead: number }>;
  readonly stat: (options: { readonly bigint: true }) => Promise<ValueFileStat>;
  readonly close: () => Promise<void>;
}

export interface ValueFileSource {
  readonly stat: (file: string) => Promise<ValueFileStat>;
  readonly open: (file: string, flags: number) => Promise<ValueFileHandle>;
}

const valueFileSource: ValueFileSource = {
  stat: (file) => stat(file, { bigint: true }),
  open,
};

// Filesystem syscalls already in flight cannot be recalled. The read's
// caller stops waiting immediately; cleanup still closes a late-opened file.
const raceAbort = async <T>(operation: Promise<T>, signal: AbortSignal): Promise<T> => {
  const { promise, reject } = Promise.withResolvers<never>();
  const onAbort = () => reject(signal.reason);
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([operation, promise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
};

type FileValue = { readonly stdin: true } | { readonly value: string };

/** Classify stdin aliases before opening, then validate the actual opened file. */
export const readFileValue = async (
  path: { readonly file: string; readonly command: string },
  signal: AbortSignal,
  source: ValueFileSource = valueFileSource,
): Promise<FileValue> => {
  const { command, file } = path;
  signal.throwIfAborted();
  try {
    const stdin = stdinIdentity();
    const listed = await raceAbort(source.stat(file), signal);
    if (isStdin(listed, stdin)) return { stdin: true };

    const read = async (blocking: boolean): Promise<FileValue> => {
      if (listed.isDirectory()) throw directoryError(command, file);
      signal.throwIfAborted();
      // A FIFO must wait for its writer, including process substitution.
      // Other devices open nonblocking so merely opening cannot stall.
      const opening = source.open(file, constants.O_RDONLY | (blocking ? 0 : (constants.O_NONBLOCK ?? 0)));
      let handle: ValueFileHandle;
      try {
        handle = await raceAbort(opening, signal);
      } catch (cause) {
        if (signal.aborted) void opening.then((late) => late.close()).catch(() => undefined);
        throw cause;
      }
      try {
        const stats = await raceAbort(handle.stat({ bigint: true }), signal);
        if (isStdin(stats, stdin)) return { stdin: true };
        if (stats.isDirectory()) throw directoryError(command, file);
        if (blocking || !stats.isFIFO()) {
          const buffer = Buffer.alloc(READ_LIMIT);
          let total = 0;
          while (total < READ_LIMIT) {
            signal.throwIfAborted();
            try {
              const { bytesRead } = await raceAbort(
                handle.read(buffer, total, READ_LIMIT - total, null),
                signal,
              );
              if (bytesRead === 0) break;
              total += bytesRead;
            } catch (cause) {
              if (!isErrnoCode(cause, "EAGAIN") && !isErrnoCode(cause, "EWOULDBLOCK")) throw cause;
              // Back off only when a nonblocking device reports no bytes ready.
              await delay(5, undefined, { signal });
            }
          }
          signal.throwIfAborted();
          if (total === READ_LIMIT) throw tooLargeError(command, file);
          return { value: decodeValueBytes(buffer.subarray(0, total), command, file) };
        }
      } catch (cause) {
        signal.throwIfAborted();
        if (cause instanceof CommandInputValidationError) throw cause;
        throw unreadableError(command, file);
      } finally {
        const closing = handle.close().catch(() => undefined);
        // A close can queue behind an abandoned read; do not wait on abort.
        if (!signal.aborted) await closing;
      }
      // The path changed into a FIFO between stat and open. Reopen in
      // blocking mode so a writer that has not arrived is not read as EOF.
      return read(true);
    };

    return await read(listed.isFIFO());
  } catch (cause) {
    signal.throwIfAborted();
    if (cause instanceof CommandInputValidationError) throw cause;
    throw openError(command, file, cause);
  }
};
