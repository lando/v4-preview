import { fstatSync } from "node:fs";
import {
  type RendererIO as RendererContractIO,
  type RendererNarrationIO,
  narrationIO,
  streamStyle,
} from "@lando/sdk/renderer";
import type { ColorMode } from "@lando/sdk/schema";
import { envColorMode, isDumbTerminal } from "./color.ts";
import { guardedWrite, isOutputBlocked, isOutputBroken } from "./native-stdio.ts";
import { outputDrainWaiters, outputStreams } from "./output-streams.ts";

export type { RendererNarrationIO } from "@lando/sdk/renderer";
export {
  detachStdioWrites,
  /** @public Core's broken-pipe tests import this in Bun subprocess eval scripts to exercise real stdio. */
  installBrokenPipeExitPolicy,
  isBrokenPipeError,
  onStdioBrokenPipe,
} from "./native-stdio.ts";
export interface RendererIO extends RendererContractIO {
  readonly stdin?: ReadableStream<Uint8Array>;
  readonly stdinIsTTY?: boolean;
  /** Resolves only after the complete prompt has reached the host's presentation sink. */
  readonly writePrompt?: (chunk: string) => Promise<true>;
}
export { RendererHost } from "./host.ts";

interface RendererInputStream {
  readonly isTTY?: boolean;
  readonly isRaw?: boolean;
  isPaused(): boolean;
  setRawMode(mode: boolean): void;
  resume(): void;
  pause(): void;
  on(event: "data", listener: (chunk: Buffer | string) => void): void;
  off(event: "data", listener: (chunk: Buffer | string) => void): void;
}

export interface StdioRendererIOOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  /** Text-only native TTY translation. Machine writers disable this. */
  readonly terminalNewlines?: boolean;
  /** The resolved color mode; absent resolves `LANDO_COLOR`, then the host conventions, from `env`. */
  readonly colorMode?: ColorMode;
}

type StdioRebuild = Pick<StdioRendererIOOptions, "terminalNewlines" | "colorMode">;

const stdioFactories = new WeakMap<RendererNarrationIO, (rebuild: StdioRebuild) => RendererIO>();

/** Wait for the write callback, not the backpressure Boolean. */
export const writePromptToStream = (stream: NodeJS.WritableStream, chunk: string): Promise<void> =>
  new Promise((resolve, reject) => {
    let active = true;
    const cleanup = () => {
      if (!active) return;
      active = false;
      stream.off("error", failed);
      stream.off("close", closed);
      outputDrainWaiters.set(stream, (outputDrainWaiters.get(stream) ?? 1) - 1);
    };
    const failed = (error: Error) => {
      cleanup();
      reject(error);
    };
    const closed = () => failed(new Error("Prompt output closed before the write completed."));
    outputDrainWaiters.set(stream, (outputDrainWaiters.get(stream) ?? 0) + 1);
    stream.once("error", failed);
    stream.once("close", closed);
    try {
      stream.write(chunk, (error) => {
        if (error) {
          // A Writable emits the error after calling back.
          reject(error);
          return;
        }
        cleanup();
        resolve();
      });
    } catch (error) {
      cleanup();
      throw error;
    }
  });

export const writePromptToHost = async (io: RendererIO, chunk: string): Promise<void> => {
  if ((await io.writePrompt?.(chunk)) !== true)
    throw new Error("The host did not acknowledge prompt delivery.");
};

export const isStdioRendererIO = (io: RendererNarrationIO): boolean => stdioFactories.has(io);

/**
 * Streams that wrap this process's own stdin. Identity survives the spreads
 * and rebuilds an IO object goes through, so a consumer can tell host stdin
 * from an injected library/test stream even when the IO object carrying it
 * is no longer the registered stdio IO.
 */
const hostStdinStreams = new WeakSet<ReadableStream<Uint8Array>>();
export const isHostStdinStream = (stream: ReadableStream<Uint8Array> | undefined): boolean =>
  stream !== undefined && hostStdinStreams.has(stream);
const narrationFactories = new WeakMap<
  RendererNarrationIO,
  (terminalNewlines: boolean) => RendererNarrationIO
>();

const terminalNewlineNormalizer = (enabled: boolean): ((chunk: string) => string) => {
  let previousCarriageReturn = false;
  return (chunk) => {
    if (!enabled || chunk.length === 0) return chunk;
    const normalized = chunk.replace(/\n/g, (_newline, offset: number) =>
      (offset === 0 ? previousCarriageReturn : chunk[offset - 1] === "\r") ? "\n" : "\r\n",
    );
    previousCarriageReturn = chunk.endsWith("\r");
    return normalized;
  };
};

/** Select text translation only for native streams; injected transports own their bytes. */
export function withStdioTerminalNewlines(io: RendererIO, terminalNewlines: boolean): RendererIO;
export function withStdioTerminalNewlines(
  io: RendererNarrationIO,
  terminalNewlines: boolean,
): RendererNarrationIO;
export function withStdioTerminalNewlines(
  io: RendererNarrationIO,
  terminalNewlines: boolean,
): RendererNarrationIO {
  return (
    stdioFactories.get(io)?.({ terminalNewlines }) ?? narrationFactories.get(io)?.(terminalNewlines) ?? io
  );
}

/**
 * Apply a color mode resolved after the IO was built. Native streams are
 * rebuilt so derived facts such as styled-pipe columns follow the mode.
 */
export const withColorMode = (io: RendererIO, colorMode: ColorMode): RendererIO => {
  if (io.colorMode === colorMode) return io;
  return stdioFactories.get(io)?.({ colorMode }) ?? { ...io, colorMode };
};

// Wider than any real terminal; bounds the padding a hostile `COLUMNS` could request.
const MAX_PIPE_COLUMNS = 1000;

const pipeColumnsFrom = (value: string | undefined): number | undefined => {
  if (value === undefined || !/^[1-9]\d{0,5}$/.test(value)) return undefined;
  return Math.min(Number(value), MAX_PIPE_COLUMNS);
};

/**
 * A pipe or socket on stdout usually feeds a process that writes to the same
 * terminal. A repainting live region would erase that process's output, so the
 * narration stays append-only line mode.
 */
const stdoutFeedsProcess = (stdout: NodeJS.WriteStream): boolean => {
  // Node types omit `fd` on `tty.WriteStream`; native and pipe stdio streams carry it.
  const fd: unknown = Reflect.get(stdout, "fd");
  if (typeof fd !== "number") return false;
  try {
    const stats = fstatSync(fd);
    return stats.isFIFO() || stats.isSocket();
  } catch {
    return false;
  }
};

export const createStdioRendererIO = (
  stdout: NodeJS.WriteStream = process.stdout,
  stderr: NodeJS.WriteStream = process.stderr,
  stdin: RendererInputStream = process.stdin,
  options: StdioRendererIOOptions = {},
): RendererIO => {
  const platform = options.platform ?? process.platform;
  // Snapshot the color inputs so reconstruction keeps the facts resolved at construction.
  const sourceEnv = options.env ?? process.env;
  const env = Object.freeze({
    NO_COLOR: sourceEnv.NO_COLOR,
    TERM: sourceEnv.TERM,
    CLICOLOR_FORCE: sourceEnv.CLICOLOR_FORCE,
    FORCE_COLOR: sourceEnv.FORCE_COLOR,
    LANDO_COLOR: sourceEnv.LANDO_COLOR,
    COLUMNS: sourceEnv.COLUMNS,
  });
  const colorMode = options.colorMode ?? envColorMode(env);
  // A styled pipe has no terminal width; `COLUMNS` supplies one.
  const pipeColumns = pipeColumnsFrom(env.COLUMNS);
  const columnsOf = (stream: NodeJS.WriteStream): number | undefined => {
    // A PTY can report 0x0 before it is sized; that is unknown width, not a
    // one-column terminal, so fall back like a pipe instead of wrapping
    // every character onto its own line.
    if (typeof stream.columns === "number" && stream.columns > 0) return stream.columns;
    return streamStyle(stream.isTTY === true, colorMode).styled ? pipeColumns : undefined;
  };
  const terminalNewlines = options.terminalNewlines !== false && platform === "win32";
  const stdoutNewlines = terminalNewlineNormalizer(terminalNewlines && stdout.isTTY === true);
  const stderrNewlines = terminalNewlineNormalizer(terminalNewlines && stderr.isTTY === true);
  const narrationTerminal = new Proxy(stderr, {
    get: (stream, key) => {
      if (key === "on" || key === "off")
        return (event: string, listener: () => void) => {
          // Bun can deliver SIGWINCH before refreshing columns and rows. Use the stream's resize event.
          stream[key](event, listener);
          return narrationTerminal;
        };
      if (key === "write")
        return (
          chunk: string | Uint8Array,
          encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
          callback?: (error?: Error | null) => void,
        ): boolean => {
          const written = guardedWrite("stderr", stream, chunk);
          if (typeof encodingOrCallback === "function") encodingOrCallback(null);
          else callback?.(null);
          return written;
        };
      const value = Reflect.get(stream, key, stream);
      return typeof value === "function" ? value.bind(stream) : value;
    },
  });
  // Host stdin is created on first access, never at IO construction: several
  // IO objects are built and rebuilt per invocation, and an eagerly created
  // `Bun.stdin.stream()` claims the pipe before any command reads it, which
  // starved later readers (and the process.stdin adapter) on Windows. The
  // stream is cached so every access names the same single-consumer source.
  let hostStdin: ReadableStream<Uint8Array> | undefined;
  const io: RendererIO = {
    stdinIsTTY: stdin.isTTY === true,
    ...(stdin === process.stdin
      ? {
          get stdin() {
            if (hostStdin === undefined) {
              hostStdin = Bun.stdin.stream();
              hostStdinStreams.add(hostStdin);
            }
            return hostStdin;
          },
        }
      : {}),
    writeStdout: (chunk) =>
      guardedWrite("stdout", stdout, typeof chunk === "string" ? stdoutNewlines(chunk) : chunk),
    writeStderr: (chunk) =>
      guardedWrite("stderr", stderr, typeof chunk === "string" ? stderrNewlines(chunk) : chunk),
    writePrompt: (chunk) => writePromptToStream(stderr, stderrNewlines(chunk)).then(() => true as const),
    ...(stdoutFeedsProcess(stdout) || isDumbTerminal(env) ? {} : { externalOutputStream: narrationTerminal }),
    colorMode,
    isTTY: stderr.isTTY === true,
    stdoutIsTTY: stdout.isTTY === true,
    get stdoutColumns() {
      return columnsOf(stdout);
    },
    get terminalColumns() {
      return columnsOf(stderr);
    },
    get terminalRows() {
      return typeof stderr.rows === "number" && stderr.rows > 0 ? stderr.rows : undefined;
    },
    subscribeInput: (onKey) => {
      if (stdin.isTTY !== true) return () => {};
      const listener = (chunk: Buffer | string): void => onKey(chunk.toString("utf8"));
      const previousRaw = stdin.isRaw === true;
      stdin.setRawMode(true);
      stdin.resume();
      stdin.on("data", listener);
      return () => {
        stdin.off("data", listener);
        stdin.setRawMode(previousRaw);
        stdin.pause();
      };
    },
  };
  const rebuild = (change: StdioRebuild) =>
    createStdioRendererIO(stdout, stderr, stdin, {
      platform,
      env,
      terminalNewlines: change.terminalNewlines ?? options.terminalNewlines !== false,
      colorMode: change.colorMode ?? colorMode,
    });
  stdioFactories.set(io, rebuild);
  narrationFactories.set(narrationIO(io), (translate) =>
    narrationIO(rebuild({ terminalNewlines: translate })),
  );
  outputStreams.set(io.writeStdout, {
    stream: stdout,
    isBroken: () => isOutputBroken(stdout),
    isBlocked: () => isOutputBlocked(stdout),
  });
  outputStreams.set(io.writeStderr, {
    stream: stderr,
    isBroken: () => isOutputBroken(stderr),
    isBlocked: () => isOutputBlocked(stderr),
  });
  return io;
};

export {
  type BufferedRendererIO,
  type BufferedRendererIOOptions,
  createBufferedRendererIO,
} from "./buffered-io.ts";
