import { closeSync, constants, fstatSync, openSync, read as readFd, writeSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { type RendererIO, isHostStdinStream, isStdioRendererIO } from "@lando/renderer/io";
import { CommandInputValidationError, type CommandStdioError } from "@lando/sdk/errors";
import { Cause, Effect, Exit } from "effect";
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
 * A `-` value on the real CLI is captured by the dispatcher before plugin
 * bootstrap (`startConfigStdinCapture`), so a producer that writes and
 * closes immediately (`printf ... | lando app:config:set ... --value-file -`)
 * is consumed promptly instead of depending on a reader attaching only
 * after bootstrap. That timing is the right shape, but it is not a proven
 * Windows fix on its own: the Windows guide scenario still hung with no
 * data and no EOF when its writer closed immediately after spawn, before
 * the child reached even this early capture, so the scenario now holds its
 * pipe open past cold child startup (see the
 * `set-value-file-stdin` guide case). It still hung with the pipe held
 * open while the capture read the descriptor synchronously, which falsified
 * the synchronous-read claim; the capture now reads asynchronously on
 * Windows too, and early capture plus the async reader plus the held-open
 * pipe is the combination under test, not a proven fix. Resolution awaits
 * the captured read,
 * with the same bounded reader, terminal refusal, and error taxonomy as
 * the late read it replaces, which remains the path for injected IO
 * (library, MCP, tests).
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

/**
 * TEMPORARY diagnostic tracing for the Windows `set-value-file-stdin` hang
 * (PR #4295): every reader/timing combination hung with empty output, so the
 * next Windows CI run must say which stage it reached. Gated on
 * `LANDO_VALUE_FILE_DEBUG=1` in the child process env; the guide scenario
 * sets it. Lines go to stderr synchronously via `writeSync(2)` so they are
 * already in the parent's capture when a timeout kills the child, and so
 * tracing never claims the `process.stderr` stream. Byte counts and stage
 * names only, never value content. Remove this helper and every call site
 * once the hang is diagnosed.
 */
let valueFileDebugExitHooksInstalled = false;

// TEMPORARY: `worker` mode emits only the stages around the write mutation
// and ACL worker, so they fit inside the 4096-char CI annotation that
// truncates the scenario's captured stderr; `1` keeps full tracing. The
// exact stages are the ones the guide scenario asserts.
const WORKER_MODE_STAGES = new Set([
  "capture-settled",
  "resolve-stdin-complete",
  "stdin-released",
  "stdin-stdhandle-replaced",
  "mutation-lock-acquired",
  "write-attempt-enter",
  "write-verb-complete",
  "mutation-body-end",
  "write-complete",
  "run-app-config-exit",
  "terminal-commit-end",
]);
const debugStageAllowed = (stage: string): boolean => {
  const mode = process.env.LANDO_VALUE_FILE_DEBUG;
  if (mode === "1") return true;
  if (mode !== "worker") return false;
  return (
    WORKER_MODE_STAGES.has(stage) ||
    stage.startsWith("worker-") ||
    stage.startsWith("lock-") ||
    stage.startsWith("mutation-") ||
    stage.startsWith("stdin-release")
  );
};
export const valueFileDebug = (stage: string, detail = ""): void => {
  if (!debugStageAllowed(stage)) return;
  if (!valueFileDebugExitHooksInstalled) {
    valueFileDebugExitHooksInstalled = true;
    // TEMPORARY: distinguishes "command finished, process held open by a
    // ref'd handle" (beforeExit never fires / fires late) from a hang inside
    // the command. Handle/request counts only; guarded because these are
    // runtime internals Bun may not expose identically.
    const counts = (): string => {
      try {
        const internals = process as unknown as {
          _getActiveHandles?: () => unknown[];
          _getActiveRequests?: () => unknown[];
        };
        return `handles=${internals._getActiveHandles?.().length ?? -1} requests=${internals._getActiveRequests?.().length ?? -1}`;
      } catch {
        return "handles=-1 requests=-1";
      }
    };
    process.on("beforeExit", () => valueFileDebug("process-before-exit", counts()));
    process.on("exit", (code) => valueFileDebug("process-exit", `code=${code} ${counts()}`));
  }
  try {
    writeSync(
      2,
      `[lando-value-file-debug] elapsedMs=${Math.round(performance.now())} stage=${stage}${detail === "" ? "" : ` ${detail}`}\n`,
    );
  } catch {
    // A diagnostic line must never break or hang the command it observes.
  }
};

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
  /**
   * Release the host stdin handle once the value has been read to EOF (or
   * refused as oversize): pause and unref `process.stdin`, then replace
   * descriptor 0 itself with the null device, so neither a stream surface
   * some other layer claimed over the same pipe nor the consumed pipe
   * handle can keep the process alive, be waited on, or be inherited by a
   * later child spawn. Pausing alone did not clear the Windows post-resolve
   * hang (PR #4295), which tracing localized inside the config write
   * mutation, whose first act on Windows spawns the private-file ACL
   * PowerShell worker: a child spawned from a process whose stdin is a
   * consumed pipe is the remaining difference from the passing file path,
   * and on Windows every inheritable handle is inherited, pipe included.
   * After this the command's stdin is the null device, which is also the
   * honest state: the value consumed stdin to EOF, so a later prompt or
   * child reading stdin sees EOF instead of the spent producer pipe.
   * Injected test sources omit it; nothing of theirs needs releasing.
   */
  readonly release?: () => void;
}

/**
 * Read descriptor 0 directly, asynchronously, on every platform: one code
 * path, so Windows cannot drift onto a reader the other platforms do not
 * prove. The history that forces this: four reader variants hung
 * identically in the Windows guide scenario, with no data and no EOF, when
 * the writer had written and closed immediately after spawn: a
 * `Bun.stdin.stream()` reader, the `process.stdin` event adapter, an async
 * descriptor read, and a synchronous descriptor read, including with the
 * dispatcher's capture attaching before plugin bootstrap. Holding the
 * scenario pipe open past cold startup removed the writer-close variable,
 * and the synchronous descriptor read still hung the full scenario timeout
 * with empty output, so the claim that a blocking `readSync(0)` completes
 * on a Windows named pipe in Bun is falsified; it may itself deadlock there,
 * and it also blocked the event loop, so no interrupt could land while it
 * waited. No bootstrap site claims stdin first that anyone has found (the
 * renderer's key subscription is terminal-only, the interaction service
 * attaches only when a prompt runs, and the IO's stdin getter is guarded at
 * every pre-command site). The combination now under test on Windows is
 * therefore early capture plus this async descriptor reader plus the
 * scenario's held-open pipe; the async reader is the one the other
 * platforms' guide scenarios prove, and choosing it over a
 * `process.stdin` adapter keeps a single descriptor path instead of
 * reintroducing a stream surface that claims the pipe. A terminal is
 * refused before any read, so the read only ever waits on a pipe or file.
 * A nonblocking descriptor with nothing ready is waited on like the file
 * reader waits. Nothing stays attached afterwards: no flowing stream,
 * paused handle, or listener keeps the process alive past EOF.
 * Cancellation cannot recall a descriptor read already in flight, so it is
 * raced: the value read settles as interrupted, and the abort path releases
 * the host stdin (pause, unref, descriptor 0 replaced with the null device)
 * so the abandoned read's pipe is not inherited by later spawns and the
 * stream handle no longer holds the process open. The descriptor read
 * itself still finishes only when the producer writes or closes.
 */
type AsyncDescriptorRead = (buffer: Buffer, offset: number, length: number) => Promise<number>;

const readDescriptorAsync: AsyncDescriptorRead = (buffer, offset, length) =>
  new Promise((resolveRead, rejectRead) => {
    readFd(0, buffer, offset, length, null, (cause, bytesRead) => {
      // TEMPORARY (see valueFileDebug): distinguishes the fd callback never
      // firing from it firing while the awaiting loop stays stuck.
      if (cause !== null)
        valueFileDebug("fd-read-callback-error", `code=${cause.code ?? "unknown"} offset=${offset}`);
      else valueFileDebug("fd-read-callback", `bytes=${bytesRead} offset=${offset}`);
      if (cause !== null) rejectRead(cause);
      else resolveRead(bytesRead);
    });
  });

/** The descriptor operations `releaseConsumedHostStdin` performs, injectable for tests. */
export interface HostStdinReleaseDeps {
  readonly pause: () => void;
  readonly unref: () => void;
  readonly closeDescriptor: (fd: number) => void;
  readonly openNullDevice: (path: string) => number;
  /** Windows only: point the Win32 standard input handle at the null device. */
  readonly replaceStandardInput: () => boolean;
}

let standardInputReplaced = false;

/**
 * Windows keeps two stdin tables: the CRT descriptor 0 and the Win32
 * standard input handle that child processes inherit. Closing descriptor 0
 * leaves the standard handle naming the spent producer pipe, and the write
 * mutation's first act on Windows is spawning the private-file ACL worker,
 * whose PowerShell then never answers on windows-x64 (PR #4295): the
 * request write succeeds, the response never arrives, while the same
 * command with a file value or on windows-arm64 completes. Replacing the
 * standard handle with an inheritable null-device handle makes every later
 * spawn inherit EOF instead of the spent pipe, which is the honest
 * post-consumption state. The handle stays open for the process lifetime,
 * like the libc bindings in engine. Best-effort: any failure returns false
 * and the command continues with the descriptor release alone.
 */
const replaceWindowsStandardInputWithNullDevice = (): boolean => {
  if (standardInputReplaced) return true;
  try {
    const ffi: typeof import("bun:ffi") = require("bun:ffi");
    const { symbols } = ffi.dlopen("kernel32.dll", {
      CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "u64"], returns: "u64" },
      SetHandleInformation: { args: ["u64", "u32", "u32"], returns: "i32" },
      SetStdHandle: { args: ["u32", "u64"], returns: "i32" },
    });
    const name = Buffer.from("NUL\0", "utf16le");
    // GENERIC_READ, read/write sharing, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL.
    const handle = symbols.CreateFileW(ffi.ptr(name), 0x8000_0000, 3, null, 3, 0x80, 0n);
    if (handle === 0xffff_ffff_ffff_ffffn) return false;
    // HANDLE_FLAG_INHERIT, so a child that inherits standard input gets EOF.
    symbols.SetHandleInformation(handle, 1, 1);
    // STD_INPUT_HANDLE is (DWORD)-10.
    if (symbols.SetStdHandle(0xffff_fff6, handle) === 0) return false;
    standardInputReplaced = true;
    return true;
  } catch {
    return false;
  }
};

const realHostStdinReleaseDeps: HostStdinReleaseDeps = {
  pause: () => process.stdin.pause(),
  unref: () => (process.stdin as { unref?: () => void }).unref?.(),
  closeDescriptor: (fd) => closeSync(fd),
  openNullDevice: (path) => openSync(path, "r"),
  replaceStandardInput: replaceWindowsStandardInputWithNullDevice,
};

/**
 * Replace a consumed stdin with the null device: pause and unref the stream
 * surface, close descriptor 0, and immediately reopen the null device onto
 * it, so no later spawn inherits the spent pipe and no later open can claim
 * descriptor 0 for an unrelated file. The close and reopen are synchronous
 * with no await between them, so nothing else in this process can take the
 * descriptor in between; an open that still lands elsewhere is closed again
 * rather than leaked. Windows reserves the standard descriptors, so there
 * the reopen lands above 0 and descriptor 0 simply stays closed; closing
 * the descriptor alone still left the Win32 standard input handle naming
 * the spent pipe for later spawns to inherit, so on Windows the standard
 * handle is replaced with the null device first (see
 * `replaceWindowsStandardInputWithNullDevice`). Best-effort throughout:
 * the value is already read, and a failed release must not fail the
 * command.
 */
export const releaseConsumedHostStdin = (
  platform: NodeJS.Platform = process.platform,
  deps: HostStdinReleaseDeps = realHostStdinReleaseDeps,
): void => {
  try {
    deps.pause();
    deps.unref();
  } catch {
    // TEMPORARY value-file diagnostic (see valueFileDebug).
    valueFileDebug("stdin-release-pause-failed");
  }
  if (platform === "win32") {
    let replaced = false;
    try {
      replaced = deps.replaceStandardInput();
    } catch {
      replaced = false;
    }
    // TEMPORARY value-file diagnostic (see valueFileDebug): confirms the
    // standard-handle replacement actually landed on Windows.
    valueFileDebug("stdin-stdhandle-replaced", `outcome=${replaced ? "yes" : "no"}`);
  }
  try {
    deps.closeDescriptor(0);
  } catch {
    // TEMPORARY value-file diagnostic (see valueFileDebug).
    valueFileDebug("stdin-release-failed", "step=close");
    return;
  }
  try {
    const fd = deps.openNullDevice(platform === "win32" ? "NUL" : "/dev/null");
    if (fd !== 0) {
      deps.closeDescriptor(fd);
      // TEMPORARY value-file diagnostic (see valueFileDebug).
      valueFileDebug("stdin-released", `fd=closed reopenFd=${fd}`);
      return;
    }
  } catch {
    // TEMPORARY value-file diagnostic (see valueFileDebug).
    valueFileDebug("stdin-released", "fd=closed reopen=failed");
    return;
  }
  // TEMPORARY value-file diagnostic (see valueFileDebug).
  valueFileDebug("stdin-released", "fd=null");
};

export const hostStdinSource = (
  // The platform is named so tests can pin that Windows takes the same async
  // descriptor read as every other platform; it selects only the null
  // device name the release reopens.
  platform: NodeJS.Platform = process.platform,
  asyncRead: AsyncDescriptorRead = readDescriptorAsync,
): HostStdinSource => ({
  isTTY: process.stdin.isTTY === true,
  read: asyncRead,
  // Only the real descriptor reader releases the real stdin; an injected
  // reader in tests must not pause or replace the test runner's own stdin.
  ...(asyncRead === readDescriptorAsync ? { release: () => releaseConsumedHostStdin(platform) } : {}),
});

const readBoundedHostStdin = async (
  host: HostStdinSource,
  command: string,
  signal: AbortSignal,
): Promise<string> => {
  const buffer = Buffer.alloc(READ_LIMIT);
  let total = 0;
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    host.release?.();
  };
  // Release synchronously on abort, not only when the raced read rejects:
  // interrupting the awaiting fiber settles it without waiting for this
  // promise, so a catch-only release can land after the dispatcher has
  // already returned its result with the producer pipe still descriptor 0.
  const releaseOnAbort = (): void => release();
  if (signal.aborted) release();
  else signal.addEventListener("abort", releaseOnAbort, { once: true });
  const aborted = new Promise<never>((_resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  // The race below subscribes; this keeps a late abort after EOF handled.
  aborted.catch(() => undefined);
  // TEMPORARY (see valueFileDebug): an EAGAIN retry streak logs its first
  // result and then every 200th (~1s at the 5ms wait), so the trace shows
  // the streak and its count without flooding stderr for the whole hang.
  let attempt = 0;
  let eagainStreak = 0;
  try {
    while (total < READ_LIMIT) {
      attempt += 1;
      if (eagainStreak === 0 || eagainStreak % 200 === 0)
        valueFileDebug("stdin-read-start", `command=${command} attempt=${attempt} total=${total}`);
      let bytesRead: number;
      try {
        bytesRead = await Promise.race([host.read(buffer, total, READ_LIMIT - total), aborted]);
      } catch (cause) {
        if (signal.aborted) {
          valueFileDebug("stdin-read-aborted", `command=${command} attempt=${attempt} total=${total}`);
          throw cause;
        }
        const code = (cause as NodeJS.ErrnoException)?.code;
        // A nonblocking descriptor whose producer is still alive reports
        // this; wait briefly instead of spinning, still interruptible.
        if (code === "EAGAIN" || code === "EWOULDBLOCK") {
          eagainStreak += 1;
          if (eagainStreak === 1 || eagainStreak % 200 === 0)
            valueFileDebug(
              "stdin-read-eagain",
              `command=${command} code=${code} streak=${eagainStreak} total=${total}`,
            );
          await Promise.race([new Promise((resolveWait) => setTimeout(resolveWait, 5)), aborted]);
          continue;
        }
        valueFileDebug(
          "stdin-read-error",
          `command=${command} code=${code ?? "unknown"} attempt=${attempt} total=${total}`,
        );
        throw unreadableError(command, "stdin");
      }
      eagainStreak = 0;
      valueFileDebug(
        "stdin-read-result",
        `command=${command} attempt=${attempt} bytes=${bytesRead} total=${total + bytesRead}`,
      );
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    // The value source is exhausted (EOF) or refused (oversize): release the
    // pipe before returning so nothing downstream waits on or is held by it.
    release();
    if (total >= READ_LIMIT) throw tooLargeError(command, "stdin");
    return decodeValueBytes(buffer.subarray(0, total), command, "stdin");
  } catch (cause) {
    // An abort (a capture nobody awaited, settled by the dispatcher after
    // bootstrap failed, or an interrupted command) only wins the race
    // above; the in-flight descriptor read is not recalled. Release the
    // host stdin here too, as the EOF path does, so a slow producer's pipe
    // is not inherited past the result and its stream handle is unref'd. A
    // plain read failure does not release: the descriptor was not consumed
    // and the command reports it unreadable with stdin as it found it.
    if (signal.aborted) release();
    throw cause;
  } finally {
    signal.removeEventListener("abort", releaseOnAbort);
  }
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
  // TEMPORARY (see valueFileDebug).
  valueFileDebug(
    "stdin-read-entry",
    `command=${command} source=${stream === undefined ? "host-fd" : "injected-stream"} terminal=${terminal ? "yes" : "no"}`,
  );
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
  const invocation = yield* CliInvocation;
  const captured = invocation.configStdinValue;
  // TEMPORARY (see valueFileDebug).
  valueFileDebug(
    "resolve-stdin-source",
    `command=${command} source=${captured === undefined ? "late-read" : "dispatcher-capture"}`,
  );
  if (captured === undefined) return yield* readStdinConfigValue(command, label, invocation.io);
  // The dispatcher started this read before bootstrap; awaiting it here
  // replays its value or its tagged failure exactly as the late read's. The
  // capture settles as an Exit so an abort (the dispatcher's signal, or its
  // finally settling a capture nobody awaited) arrives as the interrupt it
  // is, never as an unreadable value and never as a partial one; a defect
  // in the capture likewise stays a defect. Interrupting this fiber while
  // it awaits is an ordinary interruption, and the dispatcher's abort then
  // settles the capture itself.
  const exit = yield* Effect.promise(() => captured);
  // TEMPORARY (see valueFileDebug).
  valueFileDebug(
    "resolve-capture-awaited",
    `command=${command} outcome=${Exit.isSuccess(exit) ? `success bytes=${Buffer.byteLength(exit.value)}` : "failure"}`,
  );
  if (Exit.isSuccess(exit)) return exit.value;
  if (Cause.hasInterrupts(exit.cause)) return yield* Effect.interrupt;
  return yield* Effect.failCause(exit.cause);
});

/** The config `set` surfaces that accept `--value-file`, by canonical id. */
const CONFIG_SET_SURFACES: Readonly<Record<string, { readonly label: string; readonly umbrella: boolean }>> =
  {
    "app:config": { label: "app:config", umbrella: true },
    "app:config:set": { label: "app:config", umbrella: false },
    "meta:config": { label: "config", umbrella: true },
    "meta:global:config": { label: "global:config", umbrella: true },
    "meta:global:config:set": { label: "global:config", umbrella: false },
  };

const VALUE_TYPES: ReadonlyArray<string> = ["string", "number", "boolean", "json", "yaml"];

/**
 * Whether a parsed built-in invocation is a config `set` whose value must
 * come from stdin, decided from the dispatcher's own parse so aliases,
 * global flags, and flag spellings are already resolved exactly as the
 * command spec will see them. Anything `resolveConfigSetValue` would refuse
 * before reading (a non-`set` subcommand, no key named, both a value and
 * `--value-file`, an unknown `--type`) selects nothing, so those refusals
 * still happen without consuming stdin; a `-` path is the only capture, so
 * file paths and stdin-alias paths keep their late, classified read.
 */
export const configStdinCaptureTarget = (
  commandId: string,
  input: {
    readonly args: Readonly<Record<string, unknown>>;
    readonly flags: Readonly<Record<string, unknown>>;
  },
): { readonly command: string; readonly label: string } | undefined => {
  const surface = CONFIG_SET_SURFACES[commandId];
  if (surface === undefined) return undefined;
  if (surface.umbrella && input.args.subcommand !== "set") return undefined;
  if (input.flags["value-file"] !== "-") return undefined;
  if (input.args.value !== undefined) return undefined;
  const key = input.args.key ?? input.flags.path;
  if (typeof key !== "string" || key === "") return undefined;
  const type = input.flags.type;
  if (type !== undefined && (typeof type !== "string" || !VALUE_TYPES.includes(type))) return undefined;
  return { command: commandId, label: surface.label };
};

/**
 * Start reading a config `set --value-file -` value from the host stdin
 * before plugin bootstrap, returning the read for the invocation context, or
 * `undefined` when this invocation does not capture. Only stdio IO captures:
 * injected IO (library, scenario, MCP) keeps its stream for the late read,
 * and a host-proxy call's stdin is its protocol, never a value. The read is
 * the same bounded, terminal-refusing reader resolution would run, so its
 * failures keep their taxonomy when resolution awaits it. It settles as an
 * `Exit`, never a rejection: a failure nobody awaits (bootstrap refused
 * first) cannot surface as an unhandled rejection, and an abort keeps its
 * interrupt cause for resolution to replay as an interruption. The async
 * descriptor read runs while bootstrap proceeds on every platform.
 * `abort` settles a
 * read nobody awaited (the invocation ended first) so a slow producer
 * cannot keep the process alive past its result; aborting after the value
 * landed is a no-op.
 */
export const startConfigStdinCapture = (
  commandId: string,
  input: {
    readonly args: Readonly<Record<string, unknown>>;
    readonly flags: Readonly<Record<string, unknown>>;
  },
  io: RendererIO,
  signal?: AbortSignal,
  host: HostStdinSource = hostStdinSource(),
):
  | {
      readonly value: Promise<Exit.Exit<string, CommandInputValidationError | CommandStdioError>>;
      readonly abort: () => void;
    }
  | undefined => {
  const target = configStdinCaptureTarget(commandId, input);
  const stdio = isStdioRendererIO(io);
  // TEMPORARY (see valueFileDebug).
  valueFileDebug(
    "dispatcher-capture-selection",
    `command=${commandId} target=${target === undefined ? "no" : "yes"} stdio=${stdio ? "yes" : "no"}`,
  );
  if (target === undefined || !stdio) return undefined;
  const controller = new AbortController();
  const abortFromSignal = () => controller.abort(signal?.reason);
  if (signal?.aborted === true) abortFromSignal();
  else signal?.addEventListener("abort", abortFromSignal, { once: true });
  valueFileDebug("capture-read-start", `command=${target.command}`);
  const value = Effect.runPromiseExit(readStdinConfigValue(target.command, target.label, io, host), {
    signal: controller.signal,
  });
  // TEMPORARY (see valueFileDebug): settlement is logged even if nobody
  // awaits the capture, so a settled-but-never-awaited read is visible.
  void value.then((exit) =>
    valueFileDebug(
      "capture-settled",
      `command=${target.command} outcome=${
        Exit.isSuccess(exit)
          ? `success bytes=${Buffer.byteLength(exit.value)}`
          : `failure interrupts=${Cause.hasInterrupts(exit.cause) ? "yes" : "no"}`
      }`,
    ),
  );
  return {
    value,
    abort: () => {
      valueFileDebug("capture-abort-requested", `command=${target.command}`);
      signal?.removeEventListener("abort", abortFromSignal);
      controller.abort();
      valueFileDebug("capture-abort-returned", `command=${target.command}`);
    },
  };
};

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

/**
 * The value-file source, injectable so cancellation of a blocked open or a
 * retrying read is testable without a writerless FIFO or an `EAGAIN`
 * device. The real source is `node:fs/promises` unchanged.
 */
export interface ValueFileStat extends FileIdentity {
  readonly isFIFO: () => boolean;
  readonly isDirectory: () => boolean;
}

export interface ValueFileHandle {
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
  open: (file, flags) => open(file, flags),
};

/**
 * Race one filesystem operation against the abort signal. The operation
 * itself cannot be recalled once issued (a blocking FIFO open sits in the
 * thread pool until a writer arrives), so cancellation settles the caller
 * promptly and the abandoned operation's later result is discarded by the
 * caller, never mistaken for a value: an aborted read fails with the abort
 * reason, it does not succeed with the partial bytes read so far.
 */
const raceAbort = async <T>(operation: Promise<T>, signal: AbortSignal): Promise<T> => {
  if (signal.aborted) {
    operation.catch(() => undefined);
    throw signal.reason;
  }
  let onAbort: () => void = () => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
};

const waitAbortable = (signal: AbortSignal, ms: number): Promise<void> =>
  new Promise((resolveWait, rejectWait) => {
    if (signal.aborted) {
      rejectWait(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolveWait();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      rejectWait(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

/** Read an opened handle only as far as the cap plus framing slack. */
const readBoundedHandle = async (
  handle: Pick<ValueFileHandle, "read">,
  command: string,
  file: string,
  signal: AbortSignal,
): Promise<string> => {
  const buffer = Buffer.alloc(READ_LIMIT);
  let total = 0;
  while (total < READ_LIMIT) {
    if (signal.aborted) throw signal.reason;
    let bytesRead: number;
    try {
      ({ bytesRead } = await raceAbort(handle.read(buffer, total, READ_LIMIT - total, null), signal));
    } catch (cause) {
      if (signal.aborted) throw signal.reason;
      const code = (cause as NodeJS.ErrnoException)?.code;
      // A nonblocking device with nothing ready yet is waited on, the way a
      // blocking read would wait; the cap still bounds the total, and the
      // wait is abortable so an `EAGAIN` device cannot retry forever past
      // an interrupt.
      if (code === "EAGAIN" || code === "EWOULDBLOCK") {
        await waitAbortable(signal, 5);
        continue;
      }
      throw unreadableError(command, file);
    }
    if (signal.aborted) throw signal.reason;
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
 * Every step races `signal`: interrupting a writerless FIFO blocked in
 * open, or a device retrying on `EAGAIN`, settles promptly with the abort
 * reason instead of hanging, the handle is closed (a handle whose open
 * lands after the abort is closed as soon as it arrives), and no partial
 * value is ever returned.
 */
export const readFileValue = async (
  file: string,
  command: string,
  signal: AbortSignal,
  source: ValueFileSource = valueFileSource,
): Promise<{ readonly stdin: true } | { readonly value: string }> => {
  if (signal.aborted) throw signal.reason;
  const stdin = stdinIdentity();
  let listed: ValueFileStat;
  try {
    listed = await raceAbort(source.stat(file), signal);
  } catch (cause) {
    if (signal.aborted) throw signal.reason;
    throw openError(command, file, cause);
  }
  if (isStdin(listed, stdin)) return { stdin: true };
  const nonblocking = constants.O_NONBLOCK ?? 0;
  let blocking = listed.isFIFO();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (signal.aborted) throw signal.reason;
    let opening: Promise<ValueFileHandle> | undefined;
    let handle: ValueFileHandle;
    try {
      opening = source.open(file, constants.O_RDONLY | (blocking ? 0 : nonblocking));
      handle = await raceAbort(opening, signal);
    } catch (cause) {
      if (signal.aborted) {
        // The blocking open cannot be recalled; close the handle the
        // moment it eventually arrives so nothing leaks past the abort.
        if (opening !== undefined) void opening.then((late) => late.close()).catch(() => undefined);
        throw signal.reason;
      }
      throw openError(command, file, cause);
    }
    try {
      if (signal.aborted) throw signal.reason;
      const stats = await raceAbort(handle.stat({ bigint: true }), signal);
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
      return { value: await readBoundedHandle(handle, command, file, signal) };
    } catch (cause) {
      if (signal.aborted) throw signal.reason;
      if (cause instanceof CommandInputValidationError) throw cause;
      throw unreadableError(command, file);
    } finally {
      const closing = (async () => handle.close())().catch(() => undefined);
      // On abort the close is initiated but not awaited: a close queued
      // behind an unrecallable read must not delay the interrupt.
      if (!signal.aborted) await closing;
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
    readonly value?: string | undefined;
    readonly valueFile?: string | undefined;
    readonly redactValue?: boolean | undefined;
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
  // TEMPORARY (see valueFileDebug): classify the source, never log its path.
  valueFileDebug(
    "resolve-entry",
    `command=${input.command} subcommand=${input.subcommand} valueFile=${
      valueFile === undefined ? "none" : valueFile === "-" ? "stdin" : "file"
    } hasValue=${options.value === undefined ? "no" : "yes"}`,
  );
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
    // TEMPORARY (see valueFileDebug).
    valueFileDebug("resolve-stdin-complete", `command=${input.command} bytes=${Buffer.byteLength(value)}`);
    return { ...rest, value, redactValue: true };
  }
  const { cwd } = yield* CliInvocation;
  const file = isAbsolute(valueFile) ? valueFile : resolve(cwd, valueFile);
  const read = yield* Effect.tryPromise({
    try: (signal) => readFileValue(file, input.command, signal),
    catch: (cause) =>
      cause instanceof CommandInputValidationError ? cause : unreadableError(input.command, file),
  });
  const value = "stdin" in read ? yield* readStdinValue(input.command, input.label) : read.value;
  return { ...rest, value, redactValue: true };
});
