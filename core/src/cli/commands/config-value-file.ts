import { constants, fstatSync, read as readFd, readSync } from "node:fs";
import { type FileHandle, open, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { type RendererIO, isHostStdinStream, isStdioRendererIO } from "@lando/renderer/io";
import { CommandInputValidationError, type CommandStdioError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { stdinTerminalError } from "../command-stdio";

/**
 * `--value-file` for the config `set` commands: the value text comes from a
 * file, or from stdin when the path is `-`, instead of the positional
 * argument. Resolution lives in the CLI layer because it owns the invocation
 * working directory and stdin; the resolved text then goes through exactly
 * the same `--type` interpretation and refusal rules as an argument, with
 * `redactValue` set so failures never echo the content back.
 *
 * Every source is read bounded: at most the 1 MiB cap plus the slack a
 * byte-order mark and one trailing line terminator can add, so a device such
 * as `/dev/zero`, a FIFO, or a file growing while it is read cannot hang or
 * exhaust the command. A path that names the same device and inode as
 * stdin itself (`/dev/stdin`, `/dev/fd/0`, `/proc/self/fd/0`, a symlink to
 * any of those, however spelled) is stdin, with the same terminal refusal
 * and bounded read as `-`, never a second unbounded reader of the terminal
 * or pipe.
 */

/** One config value is at most 1 MiB, the cap the other config readers use. */
export const CONFIG_VALUE_FILE_MAX_BYTES = 1_048_576;

/**
 * The cap applies to the value after a leading byte-order mark (3 bytes) and
 * one trailing line terminator (at most CRLF, 2 bytes) are dropped, so a
 * source is read at most this far: one byte more proves the value oversize
 * whatever framing it carries.
 */
const READ_LIMIT = CONFIG_VALUE_FILE_MAX_BYTES + 3 + 2 + 1;

const inputError = (
  command: string,
  reason: string,
  message: string,
  remediation: string,
): CommandInputValidationError =>
  new CommandInputValidationError({
    message,
    target: command,
    field: "value-file",
    kind: "flag",
    reason,
    remediation,
  });

const tooLargeError = (command: string, source: string): CommandInputValidationError =>
  inputError(
    command,
    "too-large",
    `The value from ${source} exceeds the ${CONFIG_VALUE_FILE_MAX_BYTES}-byte limit.`,
    "Pass a smaller value, or edit the config file directly with the edit command.",
  );

const unreadableError = (command: string, source: string): CommandInputValidationError =>
  inputError(
    command,
    "unreadable",
    `Could not read the value from ${source}.`,
    "Check the --value-file path and its permissions, then retry.",
  );

/**
 * File content as the equivalent argument: a leading byte-order mark is not
 * content, and exactly one trailing line terminator is dropped, so a file
 * written by `echo`, a heredoc, or an editor means the same as the argument
 * without it. A value that must end in a newline ends the file with a blank
 * line. NUL and invalid UTF-8 are refused rather than stored.
 */
const decodeValueBytes = (bytes: Uint8Array, command: string, source: string): string => {
  // The byte-order mark is stripped here, by bytes, so the decoder below
  // keeps any further U+FEFF as content (`ignoreBOM: true`).
  const start = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  let end = bytes.byteLength;
  if (end - start >= 2 && bytes[end - 2] === 0x0d && bytes[end - 1] === 0x0a) end -= 2;
  else if (end > start && (bytes[end - 1] === 0x0a || bytes[end - 1] === 0x0d)) end -= 1;
  const value = bytes.subarray(start, end);
  if (value.byteLength > CONFIG_VALUE_FILE_MAX_BYTES) throw tooLargeError(command, source);
  if (value.includes(0))
    throw inputError(
      command,
      "nul-byte",
      `The value from ${source} contains a NUL byte, which a config file cannot store.`,
      "Pass a text value without NUL bytes.",
    );
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(value);
  } catch {
    throw inputError(
      command,
      "invalid-utf8",
      `The value from ${source} is not valid UTF-8 text.`,
      "Pass a text value, or edit the config file directly with the edit command.",
    );
  }
};

/**
 * Read chunks only as far as the cap plus framing slack, then refuse.
 * `cancel` stops the source when the cap is exceeded or the read is
 * interrupted, so neither an endless producer nor a Ctrl-C leaves a reader
 * attached to stdin. Cancellation resolves the pending read as done, which
 * must never be mistaken for end of input: an aborted read fails, it does
 * not succeed with the partial value, or `set` would write the truncation.
 */
const readBoundedChunks = async (
  readNext: () => Promise<IteratorResult<Uint8Array>>,
  cancel: () => Promise<void>,
  command: string,
  source: string,
  signal: AbortSignal,
): Promise<string> => {
  const stop = () => {
    void cancel().catch(() => undefined);
  };
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await readNext();
      if (signal.aborted) throw signal.reason;
      if (done) break;
      total += value.byteLength;
      if (total >= READ_LIMIT) {
        await cancel().catch(() => undefined);
        throw tooLargeError(command, source);
      }
      chunks.push(value);
    }
  } catch (cause) {
    if (signal.aborted) throw cause;
    if (cause instanceof CommandInputValidationError) throw cause;
    throw unreadableError(command, source);
  } finally {
    signal.removeEventListener("abort", stop);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return decodeValueBytes(bytes, command, source);
};

/** Read an injected stdin stream (library or test IO) bounded. */
export const readBoundedStream = async (
  stream: ReadableStream<Uint8Array>,
  command: string,
  signal: AbortSignal,
): Promise<string> => {
  const reader = stream.getReader();
  try {
    return await readBoundedChunks(
      () => reader.read(),
      () => reader.cancel(),
      command,
      "stdin",
      signal,
    );
  } finally {
    reader.releaseLock();
  }
};

/**
 * The host stdin source, injectable so selection and the bounded read are
 * testable off the real descriptor. `read` fills `buffer` at `offset` with
 * at most `length` bytes and resolves the count, 0 at end of input.
 */
export interface HostStdinSource {
  readonly isTTY: boolean;
  readonly read: (buffer: Buffer, offset: number, length: number) => Promise<number>;
}

/**
 * Read descriptor 0 directly. Three async surfaces over it hung identically
 * in the Windows guide scenario, with no data and no EOF: a
 * `Bun.stdin.stream()` reader, the `process.stdin` event adapter, and an
 * async descriptor read. Nothing in bootstrap claims stdin first (the
 * renderer's key subscription is terminal-only, the interaction service
 * attaches only when a prompt runs, and the IO's stdin getter is guarded at
 * every pre-command site), so the common factor is the async pipe machinery
 * itself, attached only after plugin bootstrap, by which time the scenario
 * writer has already written and closed. Windows therefore reads the
 * descriptor synchronously: a blocking read of the handle sees the pipe's
 * buffered bytes and EOF as operating-system state, however late it starts,
 * and a Windows pipe read has no nonblocking `EAGAIN` to spin on. A terminal
 * is refused before any read, so the blocking read only ever waits on a pipe
 * or file, which always delivers data or EOF; it does block the event loop
 * meanwhile, so an interrupt lands only when the producer ends or closes,
 * which is the trade for a read that completes at all. Other platforms keep
 * the async descriptor read, which their guide scenarios prove and which
 * stays interruptible; a nonblocking descriptor with nothing ready is waited
 * on like the file reader waits. Either way nothing stays attached
 * afterwards: no flowing stream, paused handle, or listener keeps the
 * process alive past EOF. Cancellation cannot recall a descriptor read
 * already in flight, so it is raced: the value read settles as interrupted
 * while the abandoned read, bounded by the cap buffer, finishes against a
 * producer that is already gone or going.
 */
type SyncDescriptorRead = (fd: number, buffer: Buffer, offset: number, length: number) => number;
type AsyncDescriptorRead = (buffer: Buffer, offset: number, length: number) => Promise<number>;

const readDescriptorAsync: AsyncDescriptorRead = (buffer, offset, length) =>
  new Promise((resolveRead, rejectRead) => {
    readFd(0, buffer, offset, length, null, (cause, bytesRead) => {
      if (cause !== null) rejectRead(cause);
      else resolveRead(bytesRead);
    });
  });

export const hostStdinSource = (
  platform: NodeJS.Platform = process.platform,
  syncRead: SyncDescriptorRead = (fd, buffer, offset, length) => readSync(fd, buffer, offset, length, null),
  asyncRead: AsyncDescriptorRead = readDescriptorAsync,
): HostStdinSource => ({
  isTTY: process.stdin.isTTY === true,
  read:
    platform === "win32"
      ? (buffer, offset, length) => Promise.resolve(syncRead(0, buffer, offset, length))
      : asyncRead,
});

const readBoundedHostStdin = async (
  host: HostStdinSource,
  command: string,
  signal: AbortSignal,
): Promise<string> => {
  const buffer = Buffer.alloc(READ_LIMIT);
  let total = 0;
  const aborted = new Promise<never>((_resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  // The race below subscribes; this keeps a late abort after EOF handled.
  aborted.catch(() => undefined);
  while (total < READ_LIMIT) {
    let bytesRead: number;
    try {
      bytesRead = await Promise.race([host.read(buffer, total, READ_LIMIT - total), aborted]);
    } catch (cause) {
      if (signal.aborted) throw cause;
      const code = (cause as NodeJS.ErrnoException)?.code;
      // Only the async path can report this (a nonblocking descriptor whose
      // producer is still alive); the Windows synchronous read blocks in the
      // operating system instead, so this wait cannot spin there.
      if (code === "EAGAIN" || code === "EWOULDBLOCK") {
        await Promise.race([new Promise((resolveWait) => setTimeout(resolveWait, 5)), aborted]);
        continue;
      }
      throw unreadableError(command, "stdin");
    }
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  if (total >= READ_LIMIT) throw tooLargeError(command, "stdin");
  return decodeValueBytes(buffer.subarray(0, total), command, "stdin");
};

/**
 * Read a `set` value from stdin. Stdio IO, IO without an explicit stdin
 * stream, and IO carrying the host's own stdin stream (however the IO
 * object was spread or rebuilt on its way here) inherit the host's stdin,
 * terminal and all, so they read descriptor 0 above and the host's own TTY
 * fact decides the terminal refusal; an injected stream (library or test
 * IO) is read as given. Stdio IO is classified without touching its stdin
 * stream, so merely selecting the host source never claims the pipe.
 */
export const readStdinConfigValue = Effect.fnUntraced(function* (
  command: string,
  label: string,
  io: RendererIO,
  host: HostStdinSource = hostStdinSource(),
) {
  const injected = isStdioRendererIO(io) ? undefined : io.stdin;
  const stream = injected !== undefined && !isHostStdinStream(injected) ? injected : undefined;
  const terminal = io.stdinIsTTY === true || (stream === undefined && host.isTTY);
  if (terminal)
    return yield* Effect.fail(
      stdinTerminalError(command, {
        valueLabel: "its value",
        remediation: `Pipe or redirect the value, for example: producer | lando ${label} set <key.path> --value-file -`,
      }),
    );
  return yield* Effect.tryPromise({
    try: (signal) =>
      stream === undefined
        ? readBoundedHostStdin(host, command, signal)
        : readBoundedStream(stream, command, signal),
    catch: (cause) =>
      cause instanceof CommandInputValidationError ? cause : unreadableError(command, "stdin"),
  });
});

const readStdinValue = Effect.fnUntraced(function* (command: string, label: string) {
  const { io } = yield* CliInvocation;
  return yield* readStdinConfigValue(command, label, io);
});

interface FileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

const stdinIdentity = (): FileIdentity | undefined => {
  try {
    const stats = fstatSync(0, { bigint: true });
    return stats.ino === 0n ? undefined : { dev: stats.dev, ino: stats.ino };
  } catch {
    return undefined;
  }
};

const isStdin = (stats: FileIdentity, stdin: FileIdentity | undefined): boolean =>
  stdin !== undefined && stats.dev === stdin.dev && stats.ino === stdin.ino;

const openError = (command: string, file: string, cause: unknown): CommandInputValidationError => {
  const code = (cause as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" || code === "ENOTDIR"
    ? inputError(
        command,
        "missing",
        `The value file ${file} does not exist.`,
        "Check the --value-file path, then retry.",
      )
    : unreadableError(command, file);
};

/** Read an opened handle only as far as the cap plus framing slack. */
const readBoundedHandle = async (handle: FileHandle, command: string, file: string): Promise<string> => {
  const buffer = Buffer.alloc(READ_LIMIT);
  let total = 0;
  while (total < READ_LIMIT) {
    let bytesRead: number;
    try {
      ({ bytesRead } = await handle.read(buffer, total, READ_LIMIT - total, null));
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException)?.code;
      // A nonblocking device with nothing ready yet is waited on, the way a
      // blocking read would wait; the cap still bounds the total.
      if (code === "EAGAIN" || code === "EWOULDBLOCK") {
        await new Promise((resolveWait) => setTimeout(resolveWait, 5));
        continue;
      }
      throw unreadableError(command, file);
    }
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  if (total >= READ_LIMIT) throw tooLargeError(command, file);
  return decodeValueBytes(buffer.subarray(0, total), command, file);
};

/**
 * Read one `--value-file` path, or report that it names stdin itself. The
 * path is statted only to choose how to open it (a FIFO opens blocking, so a
 * writer that has not written yet, as in process substitution, is waited
 * for; everything else opens nonblocking so a device cannot stall the open)
 * and to route stdin aliases before any open; the opened handle is then
 * fstatt'ed and its identity, kind, and bounded content are authoritative.
 */
const readFileValue = async (
  file: string,
  command: string,
): Promise<{ readonly stdin: true } | { readonly value: string }> => {
  const stdin = stdinIdentity();
  let listed: Awaited<ReturnType<typeof stat>>;
  try {
    listed = await stat(file, { bigint: true });
  } catch (cause) {
    throw openError(command, file, cause);
  }
  if (isStdin(listed, stdin)) return { stdin: true };
  const nonblocking = constants.O_NONBLOCK ?? 0;
  let blocking = listed.isFIFO();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let handle: FileHandle;
    try {
      handle = await open(file, constants.O_RDONLY | (blocking ? 0 : nonblocking));
    } catch (cause) {
      throw openError(command, file, cause);
    }
    try {
      const stats = await handle.stat({ bigint: true });
      if (isStdin(stats, stdin)) return { stdin: true };
      if (stats.isDirectory())
        throw inputError(
          command,
          "directory",
          `The value file ${file} is a directory.`,
          "Pass a file containing the value, or - to read stdin.",
        );
      if (stats.isFIFO() && !blocking) {
        // The path became a FIFO after the stat; reopen it blocking so a
        // delayed writer is waited for instead of read as empty.
        blocking = true;
        continue;
      }
      return { value: await readBoundedHandle(handle, command, file) };
    } catch (cause) {
      if (cause instanceof CommandInputValidationError) throw cause;
      throw unreadableError(command, file);
    } finally {
      await handle.close().catch(() => undefined);
    }
  }
  throw unreadableError(command, file);
};

/**
 * Resolve a `set` command's value source. Exactly one of the positional value
 * and `--value-file` must be present, the key must be named before any input
 * is consumed, and `--value-file` on any other subcommand is refused instead
 * of silently consuming input.
 */
export const resolveConfigSetValue: <
  T extends {
    readonly value?: string;
    readonly valueFile?: string;
    readonly redactValue?: boolean;
  },
>(
  options: T,
  input: {
    readonly command: string;
    readonly label: string;
    readonly subcommand: string;
    readonly key?: string | undefined;
    readonly path?: string | undefined;
  },
) => Effect.Effect<
  Omit<T, "valueFile"> & {
    readonly value?: string | undefined;
    readonly redactValue?: boolean | undefined;
  },
  CommandInputValidationError | CommandStdioError
> = Effect.fnUntraced(function* (options, input) {
  const { valueFile, ...rest } = options;
  if (valueFile === undefined) {
    if (input.subcommand === "set" && options.value === undefined)
      return yield* Effect.fail(
        inputError(
          input.command,
          "required",
          `\`lando ${input.label} set\` requires a value or --value-file <path>.`,
          `Usage: \`lando ${input.label} set <key.path> <value>\` or \`lando ${input.label} set <key.path> --value-file <path>\` (- reads stdin).`,
        ),
      );
    return rest;
  }
  if (input.subcommand !== "set")
    return yield* Effect.fail(
      inputError(
        input.command,
        "unsupported",
        `--value-file only applies to \`lando ${input.label} set\`.`,
        `Run \`lando ${input.label} set <key.path> --value-file <path>\`, or drop --value-file.`,
      ),
    );
  const key = input.key ?? input.path;
  if (key === undefined || key === "")
    return yield* Effect.fail(
      new CommandInputValidationError({
        message: `\`lando ${input.label} set\` requires a <key.path> before --value-file is read.`,
        target: input.command,
        field: "key",
        kind: "arg",
        reason: "required",
        remediation: `Usage: \`lando ${input.label} set <key.path> --value-file <path>\` (- reads stdin).`,
      }),
    );
  if (options.value !== undefined)
    return yield* Effect.fail(
      inputError(
        input.command,
        "conflict",
        "Pass either a value argument or --value-file, not both.",
        "Drop the value argument to read --value-file, or drop --value-file to use the argument.",
      ),
    );
  if (valueFile === "")
    return yield* Effect.fail(
      inputError(
        input.command,
        "empty",
        "--value-file requires a non-empty path.",
        "Pass a file containing the value, or - to read stdin.",
      ),
    );
  if (valueFile === "-") {
    const value = yield* readStdinValue(input.command, input.label);
    return { ...rest, value, redactValue: true };
  }
  const { cwd } = yield* CliInvocation;
  const file = isAbsolute(valueFile) ? valueFile : resolve(cwd, valueFile);
  const read = yield* Effect.tryPromise({
    try: () => readFileValue(file, input.command),
    catch: (cause) =>
      cause instanceof CommandInputValidationError ? cause : unreadableError(input.command, file),
  });
  const value = "stdin" in read ? yield* readStdinValue(input.command, input.label) : read.value;
  return { ...rest, value, redactValue: true };
});
