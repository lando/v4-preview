import { Context, type Effect, type Scope, type Stream } from "effect";
import type {
  ExecutionPolicyError,
  ExecutionSessionClosedError,
  PrivilegeError,
  ProcessExecError,
  ProcessTimeoutError,
  SecretStoreError,
  ShellExecError,
} from "../errors/index.ts";
import type { PrivilegeCredentialStatus } from "../schema/privilege.ts";

export interface ShellCommandOptions {
  /**
   * Suppress runner execution events and live sinks, returning raw output only to the caller.
   * Authored lifecycle plan metadata and bounded redacted failure context are not made confidential.
   * Private capture is limited to 1 MiB of bytes per stdout/stderr channel; overflow fails
   * and terminates the child, never returns truncated success. Stdin and ordinary exit
   * semantics are unchanged (shell nonzero exits fail; process nonzero exits are data).
   */
  readonly capture?: boolean;
  /** Uses native directory identity; defaults to the host cwd captured when execution starts. */
  readonly cwd?: string;
  /** Inherits one host environment snapshot. Explicit PWD (including empty) wins; otherwise PWD is the effective directory. */
  readonly env?: Readonly<Record<string, string>>;
  readonly shell?: "bun";
  readonly argv?: ReadonlyArray<string>;
  readonly stdinStream?: AsyncIterable<Uint8Array>;
  readonly signal?: AbortSignal;
}

/** Options for running a host script file through `ShellRunner.runScript`. */
export interface ShellScriptOptions extends ShellCommandOptions {
  /**
   * How the script reaches the host terminal. Omitted, the script's stdin is ignored.
   * `stdin` inherits Lando's stdin descriptor (pipe, file, or terminal) and still captures
   * and streams output. `terminal` also inherits stdin, after CLI progress retirement;
   * output still goes through the stream sink so redaction cannot be bypassed.
   */
  readonly hostIo?: "stdin" | "terminal";
  /** Aborting kills the script process. */
  readonly signal?: AbortSignal;
}

export interface ProcessSpawnOptions {
  /**
   * Suppress runner execution events and live observation, not stdin or exit semantics.
   * Authored lifecycle plan metadata and bounded redacted failure context are not made confidential.
   * Results/stream chunks remain raw for the authorized caller. Private output is limited
   * to 1 MiB of bytes per channel; overflow terminates the child and fails without output
   * diagnostics. Incompatible with inheritOutput, rejected before spawning.
   */
  readonly capture?: boolean;
  readonly cmd: string;
  readonly args: ReadonlyArray<string>;
  /** Native directory identity, defaulting to the host cwd at execution (stream subscription). */
  readonly cwd?: string;
  /** Overrides one inherited snapshot; explicit PWD (including empty) wins over the effective directory. */
  readonly env?: Readonly<Record<string, string>>;
  readonly stdin?: string | Uint8Array;
  /** Replace, rather than extend, the inherited host environment. */
  readonly replaceEnv?: boolean;
  /** Drop these variables from the inherited host environment; `env` may still set them. */
  readonly unsetEnv?: ReadonlyArray<string>;
  readonly stdinStream?: AsyncIterable<Uint8Array>;
  /**
   * Give the child this process's own stdin descriptor (terminal, pipe or file)
   * instead of a runner-written pipe. Only applies without stdin or stdinStream.
   */
  readonly inheritStdin?: boolean;
  /**
   * Let the child write straight to this process's stdout and stderr. The runner then
   * captures and streams nothing for them.
   */
  readonly inheritOutput?: boolean;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  /** Hide a child console window on Windows. Defaults to true; ignored on other platforms. */
  readonly windowsHide?: boolean;
  /**
   * Linux cgroup path passed through to `Bun.spawn`. Ignored on non-Linux so
   * callers can set `cgroup?: string` unconditionally.
   */
  readonly cgroup?: string;
}

export interface ProcessResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type ShellReplInput =
  | { readonly _tag: "line"; readonly line: string }
  | { readonly _tag: "interrupt" }
  | { readonly _tag: "eof" };

export interface ShellReplIO {
  readonly input: AsyncIterable<ShellReplInput>;
  readonly writeStdout: (chunk: string | Uint8Array) => void;
  readonly writeStderr: (chunk: string | Uint8Array) => void;
  /**
   * Show the prompt. `initial` pre-fills the line the user edits or submits with Enter; an IO that
   * can't pre-fill, or already holds typed-ahead input, shows an empty prompt instead.
   */
  readonly prompt?: (initial?: string) => void;
  readonly close?: () => void;
}

export interface ShellInteractiveSpec {
  /** Each executed line resolves this directory anew with the same PWD precedence as ShellCommandOptions. */
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  readonly historyFile?: string;
  readonly historyLimit?: number;
  readonly io?: ShellReplIO;
  readonly resolveSecret: (id: string) => Effect.Effect<string, SecretStoreError>;
}

export interface ShellInteractiveResult {
  readonly exitCode: number;
}

export interface ProcessStreamChunk {
  readonly kind: "stdout" | "stderr";
  readonly chunk: Uint8Array;
}

export type ProcessStreamEvent = ProcessStreamChunk | { readonly exitCode: number };

export class ProcessRunner extends Context.Service<
  ProcessRunner,
  {
    readonly run: (
      options: ProcessSpawnOptions,
    ) => Effect.Effect<ProcessResult, ProcessExecError | ProcessTimeoutError>;
    readonly stream: (
      options: ProcessSpawnOptions,
    ) => Stream.Stream<ProcessStreamChunk, ProcessExecError | ProcessTimeoutError>;
    readonly streamWithExit: (
      options: ProcessSpawnOptions,
    ) => Stream.Stream<ProcessStreamEvent, ProcessExecError | ProcessTimeoutError>;
  }
>()("@lando/core/ProcessRunner") {}

export class ShellRunner extends Context.Service<
  ShellRunner,
  {
    readonly exec: (
      command: string,
      options?: ShellCommandOptions,
    ) => Effect.Effect<ProcessResult, ShellExecError | ExecutionPolicyError | ExecutionSessionClosedError>;
    readonly run: (
      command: string,
      options?: ShellCommandOptions,
    ) => Effect.Effect<ProcessResult, ShellExecError | ExecutionPolicyError | ExecutionSessionClosedError>;
    readonly runScript: (
      path: string,
      options?: ShellScriptOptions,
    ) => Effect.Effect<ProcessResult, ShellExecError | ExecutionPolicyError | ExecutionSessionClosedError>;
    readonly interactive: (
      spec: ShellInteractiveSpec,
    ) => Effect.Effect<
      ShellInteractiveResult,
      ShellExecError | ExecutionPolicyError | ExecutionSessionClosedError
    >;
  }
>()("@lando/core/ShellRunner") {}

/** Input piped to an elevated command, never written to disk or shown. */
export interface PrivilegeElevateOptions {
  readonly stdin?: Uint8Array;
}

/**
 * Administrator access obtained once for a scope. `transport` says how: `direct` runs as root,
 * `askpass` uses `SUDO_ASKPASS`, `cached` uses a pre-existing ticket or passwordless access,
 * `prompted` holds the ticket sudo granted when it asked in this run, and `uncached` means
 * sudoers keeps no ticket, so every command asks again on the terminal.
 */
export interface PrivilegeSession {
  readonly transport: "direct" | "askpass" | "cached" | "prompted" | "uncached";
  readonly elevate: (
    command: ReadonlyArray<string>,
    options?: PrivilegeElevateOptions,
  ) => Effect.Effect<ProcessResult, PrivilegeError>;
}

/**
 * Platform elevation boundary. `credentialStatus` reports how a session would get credentials and
 * never prompts. `openSession` obtains them once for the caller's scope: an interactive run may
 * hand the terminal to the platform's own prompt, a run that cannot ask fails with a
 * `PrivilegeError` before any command runs, and closing the scope forgets a ticket the session
 * created. `elevate` is a one-off session around a single command. A nonzero exit is the
 * command's `ProcessResult`; failing to obtain privilege is a `PrivilegeError`. `purpose` is
 * human text for messages only.
 */
export class PrivilegeService extends Context.Service<
  PrivilegeService,
  {
    readonly credentialStatus: Effect.Effect<PrivilegeCredentialStatus>;
    readonly openSession: (purpose: string) => Effect.Effect<PrivilegeSession, PrivilegeError, Scope.Scope>;
    readonly elevate: (
      command: ReadonlyArray<string>,
      options?: PrivilegeElevateOptions,
    ) => Effect.Effect<ProcessResult, PrivilegeError>;
  }
>()("@lando/core/PrivilegeService") {}
