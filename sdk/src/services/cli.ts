import { Context, type Effect, type Stream } from "effect";
import type {
  EventError,
  ExecutionPolicyError,
  ExecutionSessionClosedError,
  ToolingCompileError,
  ToolingExecError,
} from "../errors/index.ts";
import type { AppPlanBase, Environment, HostTerminal, RendererCapabilities } from "../schema/index.ts";
import type { UiDocument } from "../ui/index.ts";
import type { ProviderError, RuntimeProviderShape } from "./provider.ts";

/**
 * Renderer — CLI output strategy.
 *
 * Every user-facing message flows through the `message` contract rather than
 * `console.log`; each renderer formats `info`/`warn`/`error` for its own
 * output mode (human glyphs, NDJSON, verbose payload trace).
 *
 * The `output` channel is the raw, unformatted escape hatch for command
 * *results* (already-formatted strings — tables, `--format=json` documents)
 * and process-level diagnostics. Unlike `message.*`, it performs no glyph or
 * newline injection: results go to `output.stdout`, failure diagnostics go to
 * `output.stderr`, regardless of the active mode.
 * Output effects complete only when the destination can accept more bytes,
 * propagating backpressure to producers without retaining the remaining body.
 *
 * `capabilities` is a getter returning the current immutable snapshot object
 * (at most two snapshots per run: initial, then optional monotonic promotion).
 */
export class Renderer extends Context.Service<
  Renderer,
  {
    readonly id: string;
    readonly capabilities: RendererCapabilities;
    readonly message: {
      readonly info: (body: string) => Effect.Effect<void, EventError>;
      readonly warn: (body: string) => Effect.Effect<void, EventError>;
      readonly error: (body: string, remediation?: string) => Effect.Effect<void, EventError>;
    };
    readonly output: {
      readonly stdout: (chunk: string | Uint8Array) => Effect.Effect<void>;
      readonly stderr: (chunk: string | Uint8Array) => Effect.Effect<void>;
      readonly document: (
        doc: UiDocument,
        options?: {
          readonly channel?: "stdout" | "stderr";
          readonly leadingNewline?: boolean;
          readonly plain?: string;
        },
      ) => Effect.Effect<void>;
    };
  }
>()("@lando/core/Renderer") {}

/**
 * Telemetry — optional usage stats. Off by default in CLI mode; off by
 * default in library mode.
 */
export class Telemetry extends Context.Service<
  Telemetry,
  {
    readonly enabled: boolean;
    readonly record: (event: string, data: Readonly<Record<string, unknown>>) => Effect.Effect<void, never>;
  }
>()("@lando/core/Telemetry") {}

/**
 * A normalized tooling invocation passed to a `ToolingEngine`.
 *
 * The compiler converts a parsed Landofile `tooling.<name>` task plus any
 * pass-through CLI args into one or more provider exec calls. The engine
 * does not see `cmd:` / `cmds:` / shell-wrapping rules directly — only the
 * argv form it should hand to `RuntimeProvider.exec` (or its host
 * equivalent). The order of `commands` is significant; engines execute
 * them sequentially and stop at the first non-zero exit code.
 */
export type ToolingHostStep =
  | {
      readonly kind: "shell";
      readonly source: string;
      readonly argv: ReadonlyArray<string>;
    }
  | {
      readonly kind: "argv";
      readonly argv: ReadonlyArray<string>;
    };

export interface ToolingInvocation {
  /** Tooling task name (the Landofile `tooling.<name>` key). */
  readonly tool: string;
  /** Optional declared service from the task; falls back to primary. */
  readonly service?: string;
  /** Optional unix user to execute as. */
  readonly user?: string;
  /** Optional working directory inside the service. */
  readonly cwd?: string;
  /** Optional environment overlay applied to every command. */
  readonly env?: Environment;
  /**
   * Resolved host agent-context env allowlist to forward beneath the service
   * and task env. Omitted or empty forwards nothing.
   */
  readonly agentEnvAllowlist?: ReadonlyArray<string>;
  /** Provider PTY allocation intent. Omission remains noninteractive. */
  readonly tty?: boolean;
  /** Attached output-terminal facts, independent from PTY allocation intent. */
  readonly hostTerminal?: HostTerminal;
  /** Re-iterable host stdin, keyboard or piped bytes, attached with or without a PTY; each container step acquires its own reader. */
  readonly stdinStream?: AsyncIterable<Uint8Array>;
  /** Attached terminal resize events, forwarded to each container PTY. */
  readonly terminalResize?: Stream.Stream<{ readonly columns: number; readonly rows: number }>;
  /** Host cancellation, independent of keyboard input and PTY allocation. */
  readonly signal?: AbortSignal;
  /** Pre-normalized argv forms, executed in order. */
  readonly commands: ReadonlyArray<ReadonlyArray<string>>;
  /** Structural Bun Shell forms for host execution, executed in order. */
  readonly hostSteps?: ReadonlyArray<ToolingHostStep>;
}

/**
 * Result of executing a tooling invocation: the exit code of the last
 * command that ran plus the aggregated stdout/stderr captured across all
 * commands. An engine may instead emit a channel to the invocation's output
 * sink. Per channel, emitted output owns delivery and returned content is
 * ignored; when nothing was emitted, returned content is delivered once.
 */
export interface ToolingEngineResult {
  readonly tool: string;
  readonly service: string;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  /** Services this command started, in start order. Absent when it started nothing. */
  readonly started?: readonly [string, ...string[]];
  /** Services in `started` that it started parked. Absent when it parked nothing. */
  readonly parked?: readonly [string, ...string[]];
}

/**
 * ToolingEngine — translate a tooling invocation into a sequence of provider
 * operations. Default: `providerExec`.
 *
 * Selection precedence: `tooling.<name>.engine` → Landofile-level
 * `toolingEngine` → global config `toolingEngine` → default `providerExec`.
 *
 * Engines receive a fully-normalized invocation (argv form, resolved service
 * name still authored as the task `service:` value, etc.) and an `AppPlan`
 * for any plan-level data they need (primary-service lookup, provider id).
 * Both returning and streaming engines MUST pass the contract suite. Streaming
 * adapters MUST preserve returning-engine output independently on each channel.
 */
export class ToolingEngine extends Context.Service<
  ToolingEngine,
  {
    readonly id: string;
    readonly run: (
      invocation: ToolingInvocation,
      plan: AppPlanBase,
      provider: RuntimeProviderShape,
    ) => Effect.Effect<
      ToolingEngineResult,
      | ExecutionPolicyError
      | ExecutionSessionClosedError
      | ProviderError
      | ToolingCompileError
      | ToolingExecError
    >;
  }
>()("@lando/core/ToolingEngine") {}

/**
 * SchemaValidator — validate Landofile/manifest data. Default: Effect Schema.
 */
export class SchemaValidator extends Context.Service<
  SchemaValidator,
  {
    readonly id: string;
  }
>()("@lando/core/SchemaValidator") {}

/**
 * CommandFramework — argv parsing, manifest, help, plugin install commands.
 *
 * Default: native Lando dispatcher. Replaceable but not recommended.
 */
export class CommandFramework extends Context.Service<
  CommandFramework,
  {
    readonly id: string;
  }
>()("@lando/core/CommandFramework") {}
