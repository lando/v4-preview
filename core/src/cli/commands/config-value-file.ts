import { constants, fstatSync } from "node:fs";
import { type FileHandle, open, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { type RendererIO, isStdioRendererIO } from "@lando/renderer/io";
import { CommandInputValidationError, type CommandStdioError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { type CommandStdioStdin, stdinTerminalError } from "../command-stdio";
import { cancellableTerminalStdin } from "./terminal-stdin";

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
 * attached to stdin.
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
      if (done) break;
      total += value.byteLength;
      if (total >= READ_LIMIT) {
        await cancel().catch(() => undefined);
        throw tooLargeError(command, source);
      }
      chunks.push(value);
    }
  } catch (cause) {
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
const readBoundedStream = async (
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
 * Read the host's stdin through the `process.stdin` event adapter, the way
 * the `db:import` stdio grant does. A `Bun.stdin.stream()` reader attached
 * this late, after command startup, does not reliably deliver a Windows
 * pipe's data or EOF (the guide scenario hung with no output), and it
 * cannot resume a stdin an earlier consumer paused; the adapter resumes
 * it, detaches on cancel, and delivers EOF.
 */
const readBoundedHostStdin = async (
  input: CommandStdioStdin,
  command: string,
  signal: AbortSignal,
): Promise<string> => {
  const iterator = cancellableTerminalStdin(input)[Symbol.asyncIterator]();
  try {
    return await readBoundedChunks(
      () => iterator.next(),
      async () => {
        await iterator.return?.();
      },
      command,
      "stdin",
      signal,
    );
  } finally {
    await iterator.return?.().catch(() => undefined);
  }
};

/**
 * Read a `set` value from stdin. Stdio IO and IO without an explicit stdin
 * stream inherit the host's stdin, terminal and all, so they read through
 * the host adapter above and the host's own TTY fact decides the terminal
 * refusal; an injected stream (library or test IO) is read as given. The
 * host input is injectable so the selection is testable off the real stdin.
 */
export const readStdinConfigValue = Effect.fnUntraced(function* (
  command: string,
  label: string,
  io: RendererIO,
  hostStdin: CommandStdioStdin = process.stdin,
) {
  const host = isStdioRendererIO(io) || io.stdin === undefined;
  const terminal = io.stdinIsTTY === true || (host && hostStdin.isTTY === true);
  if (terminal)
    return yield* Effect.fail(
      stdinTerminalError(command, {
        valueLabel: "its value",
        remediation: `Pipe or redirect the value, for example: producer | lando ${label} set <key.path> --value-file -`,
      }),
    );
  const stream = host ? undefined : io.stdin;
  return yield* Effect.tryPromise({
    try: (signal) =>
      stream === undefined
        ? readBoundedHostStdin(hostStdin, command, signal)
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
