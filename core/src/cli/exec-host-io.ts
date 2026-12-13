import { activeColorMode } from "@lando/engine/runtime/cli-options";
import { envColorMode } from "@lando/renderer/color";
import { isStdioRendererIO } from "@lando/renderer/io";
import type { ExecAppOptions } from "@lando/sdk/app";
import type { ColorMode, HostTerminal } from "@lando/sdk/schema";
import type { ToolingInvocation } from "@lando/sdk/services";
import { Effect, Queue, Stream } from "effect";
import type { CliInvocationContext } from "../runtime/invocation-context";
import { invocationColorMode } from "./color-selection";
import { cancellableTerminalStdin } from "./commands/terminal-stdin";

type ExecAppSignalOptions = ExecAppOptions & { readonly signal?: AbortSignal };

export type ExecAppHostOptions = ExecAppSignalOptions & {
  readonly stdinStream?: AsyncIterable<Uint8Array>;
  readonly terminalResize?: Stream.Stream<{ readonly columns: number; readonly rows: number }>;
  readonly hostTerminal?: HostTerminal;
};

interface RawModeStdin {
  readonly isTTY?: boolean;
  readonly isRaw?: boolean;
  readonly readableFlowing: boolean | null;
  readonly setRawMode?: (enabled: boolean) => unknown;
  readonly resume: () => unknown;
  readonly pause: () => unknown;
}

interface InheritedStdin extends RawModeStdin, AsyncIterable<Uint8Array> {
  readonly iterator: (options: { readonly destroyOnReturn: boolean }) => AsyncIterator<Uint8Array>;
}

interface TerminalOutput {
  readonly isTTY?: boolean;
  readonly columns?: number;
  readonly rows?: number;
  readonly on?: (event: "resize", listener: () => void) => unknown;
  readonly off?: (event: "resize", listener: () => void) => unknown;
}

/** The host facts a container terminal borrows: terminal names from env, color from the resolved mode. */
export interface TerminalHost {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly colorMode: ColorMode;
}

const processTerminalHost = (): TerminalHost => ({
  env: process.env,
  colorMode: activeColorMode() ?? envColorMode(process.env),
});

const invocationTerminalHost = (invocation: Pick<CliInvocationContext, "io" | "env">): TerminalHost => ({
  env: invocation.env,
  colorMode: invocationColorMode(invocation),
});

export const attachedHostTerminal = (
  output: TerminalOutput = process.stdout,
  host: TerminalHost = processTerminalHost(),
): HostTerminal | undefined => {
  if (output.isTTY !== true) return undefined;
  const term = host.env.TERM;
  const colorterm = host.env.COLORTERM;
  const columns = output.columns;
  const rows = output.rows;
  return {
    ...(host.colorMode === "never" ? { noColor: true } : {}),
    ...(term === undefined || term.length === 0 ? {} : { term }),
    ...(colorterm === undefined || colorterm.length === 0 ? {} : { colorterm }),
    ...(typeof columns === "number" && Number.isInteger(columns) && columns > 0 ? { columns } : {}),
    ...(typeof rows === "number" && Number.isInteger(rows) && rows > 0 ? { rows } : {}),
  };
};

const stdoutResizeStream = (
  output: TerminalOutput,
): Stream.Stream<{ readonly columns: number; readonly rows: number }> =>
  Stream.callback((emit) => {
    const onResize = (): void => {
      const columns = output.columns;
      const rows = output.rows;
      if (
        typeof columns === "number" &&
        Number.isInteger(columns) &&
        columns > 0 &&
        typeof rows === "number" &&
        Number.isInteger(rows) &&
        rows > 0
      ) {
        Queue.offerUnsafe(emit, { columns, rows });
      }
    };
    output.on?.("resize", onResize);
    return Effect.addFinalizer(() => Effect.sync(() => output.off?.("resize", onResize)));
  });

const acquireInheritedStdinRawMode = (stdin: RawModeStdin): (() => void) => {
  const setRawMode = stdin.setRawMode?.bind(stdin);
  if (setRawMode === undefined || stdin.isTTY !== true) return () => {};
  const wasRaw = stdin.isRaw === true;
  const wasFlowing = stdin.readableFlowing === true;
  setRawMode(true);
  stdin.resume();
  return () => {
    setRawMode(wasRaw);
    if (wasFlowing) stdin.resume();
    else stdin.pause();
  };
};

export const withInheritedStdinRawMode = <A, E, R>(
  enabled: boolean,
  effect: Effect.Effect<A, E, R>,
  stdin: RawModeStdin = process.stdin,
): Effect.Effect<A, E, R> => {
  if (!enabled) return effect;
  return Effect.acquireUseRelease(
    Effect.sync(() => acquireInheritedStdinRawMode(stdin)),
    () => effect,
    (restore) => Effect.sync(restore),
  );
};

const assembleExecHostIo = (
  options: ExecAppSignalOptions,
  input: {
    readonly stdinIsTTY: boolean;
    readonly output: TerminalOutput;
    readonly host: TerminalHost;
    readonly stdinStream?: AsyncIterable<Uint8Array>;
    readonly resize?: Stream.Stream<{ readonly columns: number; readonly rows: number }>;
  },
): ExecAppHostOptions => {
  // A PTY needs terminal stdin; closing a pipe into a PTY does not deliver EOF.
  const tty = options.tty === true && input.stdinIsTTY;
  const hostTerminal = attachedHostTerminal(input.output, input.host);
  const inheritStdin = options.interactive === true || !input.stdinIsTTY;
  const terminalEnvironment = tty
    ? {
        COLUMNS: String(input.output.columns || 80),
        LINES: String(input.output.rows || 24),
        ...options.env,
      }
    : undefined;
  return {
    ...options,
    tty,
    ...(terminalEnvironment === undefined ? {} : { env: terminalEnvironment }),
    ...(hostTerminal === undefined ? {} : { hostTerminal }),
    ...(tty && hostTerminal !== undefined && input.resize !== undefined
      ? { terminalResize: input.resize }
      : {}),
    ...(inheritStdin && input.stdinStream !== undefined ? { stdinStream: input.stdinStream } : {}),
  };
};

export const attachExecHostIo = (
  options: ExecAppSignalOptions,
  stdin: InheritedStdin = process.stdin,
  output: TerminalOutput = process.stdout,
  host: TerminalHost = processTerminalHost(),
): ExecAppHostOptions => {
  const stdinIsTTY = stdin.isTTY === true;
  const inheritStdin = options.interactive === true || !stdinIsTTY;
  return assembleExecHostIo(options, {
    stdinIsTTY,
    output,
    host,
    resize: stdoutResizeStream(output),
    ...(inheritStdin
      ? {
          stdinStream:
            stdin === process.stdin
              ? cancellableTerminalStdin(process.stdin)
              : { [Symbol.asyncIterator]: () => stdin.iterator({ destroyOnReturn: false }) },
        }
      : {}),
  });
};

export interface CliExecHostIoInput {
  readonly invocation: Pick<CliInvocationContext, "io" | "env">;
  readonly base: ExecAppSignalOptions;
  readonly machine: boolean;
  readonly interactive: boolean;
  readonly ttyRequested: boolean;
}

export interface CliExecHostIoResolution {
  readonly options: ExecAppHostOptions;
  readonly rawMode: boolean;
}

export const resolveCliExecHostIo = (input: CliExecHostIoInput): CliExecHostIoResolution => {
  const { invocation, base, machine, interactive, ttyRequested } = input;
  if (!isStdioRendererIO(invocation.io)) {
    const effectiveInteractive = !machine && interactive;
    const columns = invocation.io.stdoutColumns ?? invocation.io.terminalColumns;
    const rows = invocation.io.terminalRows;
    const output: TerminalOutput = machine
      ? { isTTY: false }
      : {
          isTTY: invocation.io.stdoutIsTTY === true,
          ...(columns === undefined ? {} : { columns }),
          ...(rows === undefined ? {} : { rows }),
        };
    return {
      options: assembleExecHostIo(
        {
          ...base,
          tty: !machine && ttyRequested,
          interactive: effectiveInteractive,
        },
        {
          stdinIsTTY: invocation.io.stdinIsTTY === true,
          output,
          host: invocationTerminalHost(invocation),
          ...(invocation.io.stdin === undefined ? {} : { stdinStream: invocation.io.stdin }),
        },
      ),
      rawMode: false,
    };
  }
  if (machine) {
    return {
      options: attachExecHostIo(
        { ...base, tty: false, interactive: false },
        process.stdin,
        process.stdout,
        invocationTerminalHost(invocation),
      ),
      rawMode: false,
    };
  }
  const attached = attachExecHostIo(
    { ...base, tty: ttyRequested, interactive },
    process.stdin,
    process.stdout,
    invocationTerminalHost(invocation),
  );
  return {
    options: attached,
    rawMode: attached.tty === true && interactive,
  };
};

export const toolingHostStdin = (
  enabled: boolean,
  stdin: Pick<RawModeStdin, "isTTY"> = process.stdin,
  output: Pick<TerminalOutput, "isTTY"> = process.stdout,
): "piped" | "keyboard" | "none" =>
  stdin.isTTY !== true ? "piped" : enabled && output.isTTY === true ? "keyboard" : "none";

export const resolveCliToolingStdinMode = (
  context: Pick<CliInvocationContext, "io"> | undefined,
  enabled: boolean,
  detect: typeof toolingHostStdin = toolingHostStdin,
): "piped" | "keyboard" | "none" => {
  if (context === undefined || isStdioRendererIO(context.io)) {
    return detect(enabled);
  }
  if (context.io.stdin === undefined) return "none";
  return detect(
    enabled,
    { isTTY: context.io.stdinIsTTY === true },
    { isTTY: context.io.stdoutIsTTY === true },
  );
};

export const attachToolingHostIo = (
  enabled: boolean,
  stdin: InheritedStdin = process.stdin,
  output: TerminalOutput = process.stdout,
  host: TerminalHost = processTerminalHost(),
): Pick<ToolingInvocation, "tty" | "hostTerminal" | "stdinStream" | "terminalResize"> & {
  readonly restore: () => void;
} => {
  const readers = new Set<() => void>();
  const restore = (): void => {
    for (const release of readers) release();
  };
  const mode = toolingHostStdin(enabled, stdin, output);
  if (mode === "piped") {
    const attached = attachExecHostIo({ command: [], tty: false }, stdin, output, host);
    return {
      tty: false,
      ...(attached.stdinStream === undefined ? {} : { stdinStream: attached.stdinStream }),
      restore,
    };
  }
  const hostTerminal = mode === "keyboard" ? attachedHostTerminal(output, host) : undefined;
  if (hostTerminal === undefined) return { tty: false, restore };
  const attached = attachExecHostIo({ command: [], tty: true, interactive: true }, stdin, output, host);
  const input = attached.stdinStream;
  return {
    tty: true,
    hostTerminal,
    restore,
    ...(attached.terminalResize === undefined ? {} : { terminalResize: attached.terminalResize }),
    ...(input === undefined
      ? {}
      : {
          stdinStream: {
            [Symbol.asyncIterator]: () => {
              const restoreRawMode = acquireInheritedStdinRawMode(stdin);
              const release = (): void => {
                if (readers.delete(release)) restoreRawMode();
              };
              readers.add(release);
              let iterator: AsyncIterator<Uint8Array>;
              try {
                iterator = input[Symbol.asyncIterator]();
              } catch (error) {
                release();
                throw error;
              }
              return {
                next: async () => {
                  try {
                    const result = await iterator.next();
                    if (result.done) release();
                    return result;
                  } catch (error) {
                    release();
                    throw error;
                  }
                },
                return: async () => {
                  try {
                    return iterator.return?.() ?? { done: true, value: undefined };
                  } finally {
                    release();
                  }
                },
                throw: async (error: unknown) => {
                  try {
                    if (iterator.throw !== undefined) return iterator.throw(error);
                    const closing = iterator.return?.();
                    release();
                    await closing;
                    throw error;
                  } finally {
                    release();
                  }
                },
              };
            },
          },
        }),
  };
};

export const resolveCliToolingHostIo = (
  context: Pick<CliInvocationContext, "io" | "env"> | undefined,
  enabled: boolean,
  attach: typeof attachToolingHostIo = attachToolingHostIo,
): ReturnType<typeof attachToolingHostIo> => {
  if (context === undefined || isStdioRendererIO(context.io)) {
    return attach(
      enabled,
      process.stdin,
      process.stdout,
      context === undefined ? processTerminalHost() : invocationTerminalHost(context),
    );
  }
  const mode = resolveCliToolingStdinMode(context, enabled);
  if (mode === "none") {
    return { tty: false, restore: () => {} };
  }
  if (mode === "piped") {
    return {
      tty: false,
      ...(context.io.stdin === undefined ? {} : { stdinStream: context.io.stdin }),
      restore: () => {},
    };
  }
  const columns = context.io.stdoutColumns ?? context.io.terminalColumns;
  const rows = context.io.terminalRows;
  const output: TerminalOutput = {
    isTTY: context.io.stdoutIsTTY === true,
    ...(columns === undefined ? {} : { columns }),
    ...(rows === undefined ? {} : { rows }),
  };
  const hostTerminal = attachedHostTerminal(output, invocationTerminalHost(context));
  if (hostTerminal === undefined) return { tty: false, restore: () => {} };
  return {
    tty: true,
    hostTerminal,
    ...(context.io.stdin === undefined ? {} : { stdinStream: context.io.stdin }),
    restore: () => {},
  };
};
