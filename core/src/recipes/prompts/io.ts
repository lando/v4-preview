/**
 * Prompt I/O abstraction for the recipe prompt runtime.
 *
 * The runtime is decoupled from `process.stdin`/`process.stderr` so
 * unit tests can supply scripted input streams and capture transcripts
 * byte-for-byte. Production code uses {@link createStdioPromptIO}.
 */

import { writePromptToStream } from "@lando/renderer/io";

import { PromptCancelledError } from "./driver";

/** Captured write stream payload. Either a string or a raw byte buffer. */
export type PromptIOWriteChunk = string;

// Reject a pending read with PromptCancelledError when `signal` aborts, so the
// caller's `finally` (raw-mode restore) runs; the underlying read is abandoned
// (JS reads cannot be force-cancelled). The abort listener is always removed.
const raceAbort = async <T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> => {
  if (signal === undefined) return promise;
  if (signal.aborted) throw new PromptCancelledError("Prompt aborted.");
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      reject(new PromptCancelledError("Prompt aborted."));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
};

/** Reader options applied per `readLine` invocation. */
export interface PromptReadOptions {
  /**
   * When true, the implementation MUST NOT echo input back to the
   * transcript (or any visible surface) and MUST NOT include the
   * returned value in any user-visible log, error, or message.
   * Used for `secret` prompts.
   */
  readonly secret?: boolean;
}

/** Pluggable prompt I/O surface. */
export interface PromptIO {
  /** Read a newline-stripped line, or `undefined` when no input remains. */
  readonly readLine: (options?: PromptReadOptions) => Promise<string | undefined>;
  /** Write to the user-visible prompt transcript on stderr. */
  readonly write: (chunk: PromptIOWriteChunk) => void | Promise<void>;
  /** Write to the diagnostic surface (stderr-equivalent) — validation messages, banners. */
  readonly writeError: (chunk: PromptIOWriteChunk) => void | Promise<void>;
  /** True when the user-facing transcript is a real terminal. */
  readonly isTTY: boolean;
}

/**
 * Line reader over a Node Readable. It keeps no input between reads: bytes after a
 * line go back to the stream, so input typed or pasted ahead reaches each question
 * in order, whichever reader asks it.
 */
export interface PromptLineReader {
  readonly readLine: (signal?: AbortSignal) => Promise<string | undefined>;
  /**
   * Read a line typed with echo off: Enter arrives as `\r`, backspace (0x7f / 0x08)
   * edits, and Ctrl-C (0x03) cancels with `PromptCancelledError`.
   */
  readonly readSecretLine: (signal?: AbortSignal) => Promise<string | undefined>;
}

type ReadableEndedStream = NodeJS.ReadableStream & { readonly readableEnded: boolean };

const hasReadableEnded = (stream: NodeJS.ReadableStream): stream is ReadableEndedStream =>
  "readableEnded" in stream && typeof stream.readableEnded === "boolean";

/** A line taken from the front of the buffer, or a cancelled secret, and what follows it. */
type Taken =
  | { readonly kind: "line"; readonly line: string; readonly rest: string; readonly endedWithCr: boolean }
  | { readonly kind: "cancelled"; readonly rest: string };

/**
 * The line before the first Enter at `index`, which a raw-mode `\r` ends as much as a cooked `\n`.
 * The `\n` of a `\r\n` in the same buffer belongs to that Enter.
 */
const endLine = (line: string, buffer: string, index: number): Taken => {
  const rest = buffer.slice(index + 1);
  return buffer.charAt(index) === "\r" && rest.startsWith("\n")
    ? { kind: "line", line, rest: rest.slice(1), endedWithCr: false }
    : { kind: "line", line, rest, endedWithCr: buffer.charAt(index) === "\r" };
};

const takeLine = (buffer: string): Taken | undefined => {
  const end = buffer.search(/[\r\n]/u);
  return end === -1 ? undefined : endLine(buffer.slice(0, end), buffer, end);
};

const takeSecretLine = (buffer: string): Taken | undefined => {
  const characters: string[] = [];
  let index = 0;
  // Code points, so one backspace erases a whole astral character.
  for (const ch of buffer) {
    if (ch === "\n" || ch === "\r") return endLine(characters.join(""), buffer, index);
    if (ch === "\x03") return { kind: "cancelled", rest: buffer.slice(index + ch.length) };
    if (ch === "\x7f" || ch === "\b") characters.pop();
    else characters.push(ch);
    index += ch.length;
  }
  return undefined;
};

export const createLineReader = (stream: NodeJS.ReadableStream): PromptLineReader => {
  let done = false;

  const text = (chunk: Buffer | string | null): string =>
    chunk === null ? "" : typeof chunk === "string" ? chunk : chunk.toString("utf8");

  /**
   * Hand bytes after the line back to the stream, so whichever reader asks next (this one or a
   * prompt driver reading stdin itself) sees them. A `\n` already waiting behind an ending `\r`
   * belongs to that Enter; a `\n` that arrives later is the next answer.
   */
  const giveBack = (taken: Taken): void => {
    let rest = taken.rest;
    if (taken.kind === "line" && taken.endedWithCr && rest === "") {
      rest = text(stream.read());
      if (rest.startsWith("\n")) rest = rest.slice(1);
    }
    if (rest !== "") stream.unshift(Buffer.from(rest, "utf8"));
  };

  const read = (
    take: (input: string) => Taken | undefined,
    tail: (input: string) => string,
    signal?: AbortSignal,
  ): Promise<string | undefined> => {
    if (hasReadableEnded(stream) && stream.readableEnded) done = true;
    if (done) {
      stream.pause();
      return Promise.resolve(undefined);
    }
    if (signal?.aborted === true) {
      stream.pause();
      return Promise.reject(new PromptCancelledError("Prompt aborted."));
    }

    return new Promise<string | undefined>((resolve, reject) => {
      let buffer = "";
      let settled = false;
      const cleanup = (): void => {
        if (settled) return;
        settled = true;
        stream.off("data", onData);
        stream.off("end", onEnd);
        stream.off("error", onError);
        signal?.removeEventListener("abort", onAbort);
        stream.pause();
      };
      const onData = (chunk: Buffer | string): void => {
        buffer += text(chunk);
        const taken = take(buffer);
        if (taken === undefined) return;
        // Detach first: `read()` emits the chunk it returns, and `unshift` must not loop back here.
        cleanup();
        giveBack(taken);
        if (taken.kind === "cancelled")
          reject(new PromptCancelledError("Prompt cancelled by user (Ctrl-C)."));
        else resolve(taken.line);
      };
      const onEnd = (): void => {
        done = true;
        cleanup();
        resolve(buffer === "" ? undefined : tail(buffer));
      };
      const onError = (cause: unknown): void => {
        cleanup();
        reject(cause);
      };
      const onAbort = (): void => {
        cleanup();
        // An unanswered partial line stays readable for the next question.
        if (buffer !== "") stream.unshift(Buffer.from(buffer, "utf8"));
        reject(new PromptCancelledError("Prompt aborted."));
      };

      stream.on("data", onData);
      stream.on("end", onEnd);
      stream.on("error", onError);
      signal?.addEventListener("abort", onAbort, { once: true });
      stream.resume();
    });
  };

  return {
    readLine: (signal) => read(takeLine, (rest) => rest, signal),
    readSecretLine: (signal) =>
      read(
        takeSecretLine,
        (rest) => {
          const taken = takeSecretLine(`${rest}\n`);
          return taken?.kind === "line" ? taken.line : "";
        },
        signal,
      ),
  };
};

/** A terminal stdin that can turn echo and line editing off. */
type RawModeStream = NodeJS.ReadableStream & {
  readonly isRaw: boolean;
  readonly setRawMode: (mode: boolean) => unknown;
};

const canSetRawMode = (stream: NodeJS.ReadableStream): stream is RawModeStream =>
  "setRawMode" in stream && typeof stream.setRawMode === "function";

interface StdioPromptIOOptions {
  readonly stdin?: NodeJS.ReadableStream;
  readonly stderr?: NodeJS.WritableStream;
  /** Aborting this signal rejects an in-flight `readLine` with `PromptCancelledError`. */
  readonly signal?: AbortSignal;
  /** Reuse a persistent reader across batches so buffered input survives between calls. */
  readonly lineReader?: PromptLineReader;
}

/**
 * Build a `PromptIO` backed by the host's stdin/stdout/stderr (or the
 * provided streams). Secret reads do NOT echo characters: input is read
 * silently regardless of whether the upstream is a TTY.
 */
export const createStdioPromptIO = (options: StdioPromptIOOptions = {}): PromptIO => {
  const stdin = options.stdin ?? process.stdin;
  const stderr = options.stderr ?? process.stderr;
  const signal = options.signal;
  const reader = options.lineReader ?? createLineReader(stdin);
  const isTTY = "isTTY" in stdin && stdin.isTTY === true && "isTTY" in stderr && stderr.isTTY === true;

  const readLine = async (readOptions?: PromptReadOptions): Promise<string | undefined> => {
    const secret = readOptions?.secret === true;
    if (!secret) {
      return reader.readLine(signal);
    }
    if (isTTY && canSetRawMode(stdin)) {
      const wasRaw = stdin.isRaw;
      try {
        stdin.setRawMode(true);
        return await reader.readSecretLine(signal);
      } finally {
        stdin.setRawMode(wasRaw);
        // Raw mode did not echo the Enter that ended the line.
        stderr.write("\n");
      }
    }
    return reader.readLine(signal);
  };

  return {
    readLine,
    write: (chunk) => raceAbort(writePromptToStream(stderr, chunk), signal),
    writeError: (chunk) => {
      stderr.write(chunk);
    },
    isTTY,
  };
};

/** A `PromptIO` implementation that pulls scripted answers from memory. */
export interface BufferedPromptIO extends PromptIO {
  /** Read everything written to the stdout-equivalent surface. */
  readonly stdout: () => string;
  /** Read everything written to the stderr-equivalent surface. */
  readonly stderr: () => string;
}

/**
 * Build a `PromptIO` for tests. `inputs` is consumed line-by-line: each
 * call to `readLine` returns the next entry. Running out of scripted
 * lines throws — tests should provide exactly as many answers as the
 * runtime will read (including answers for re-prompt loops).
 */
export const createBufferedPromptIO = (options: {
  readonly inputs: ReadonlyArray<string>;
  readonly isTTY?: boolean;
}): BufferedPromptIO => {
  let cursor = 0;
  const stdoutBuffer: string[] = [];
  const stderrBuffer: string[] = [];

  return {
    isTTY: options.isTTY ?? false,
    readLine: async (_readOptions?: PromptReadOptions) => {
      if (cursor >= options.inputs.length) {
        throw new Error(`BufferedPromptIO ran out of scripted inputs after ${cursor.toString()} reads.`);
      }
      const answer = options.inputs[cursor];
      cursor += 1;
      return answer as string;
    },
    write: (chunk) => {
      stdoutBuffer.push(chunk);
    },
    writeError: (chunk) => {
      stderrBuffer.push(chunk);
    },
    stdout: () => stdoutBuffer.join(""),
    stderr: () => stderrBuffer.join(""),
  };
};
