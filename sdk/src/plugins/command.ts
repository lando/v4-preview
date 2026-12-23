import type { Effect, Schema, Stream } from "effect";

import type { CommandStdioError } from "../errors/command.ts";
import type { CommandCompletion, CommandStreamingMode } from "../schema/machine-output.ts";
import type { BootstrapLevel } from "../schema/primitives.ts";

/** Built-in command namespaces (`app`, `apps`, `meta`). */
export type ExecutableCommandCoreNamespace = "app" | "apps" | "meta";

/**
 * Core namespace or a plugin-owned command topic prefix.
 * The `(string & {})` arm preserves literal completion for core namespaces.
 */
export type ExecutableCommandNamespace = ExecutableCommandCoreNamespace | (string & {});

export type ExecutableCommandValue = string | number | boolean;

export interface ExecutableCommandFlagSpec {
  readonly type: "boolean" | "option" | "string" | "number";
  readonly description?: string;
  readonly valueType?: "string" | "integer";
  readonly required?: boolean;
  readonly default?: ExecutableCommandValue | undefined;
  readonly multiple?: boolean;
  readonly options?: ReadonlyArray<string>;
  /** True when the flag carries secret material that must stay masked in lifecycle events, logs, and MCP. */
  readonly sensitive?: boolean;
  /**
   * Optional per-value parser.
   *
   * Invoked once per supplied scalar occurrence after primitive conversion
   * (string / number / boolean) and before options validation. May return a
   * value synchronously or via `Promise`. A throw or rejection surfaces as
   * `CommandInputValidationError`.
   */
  readonly parse?: (input: string) => unknown | Promise<unknown>;
}

export interface ExecutableCommandArgSpec {
  readonly type: "option" | "string";
  readonly description?: string;
  readonly valueType?: "string" | "integer";
  readonly required?: boolean;
  readonly default?: ExecutableCommandValue | undefined;
  readonly options?: ReadonlyArray<string>;
  readonly multiple?: boolean;
  /** True when the positional arg carries secret material that must stay masked in logs, events, and MCP. */
  readonly sensitive?: boolean;
  /**
   * The bare value `-` selects the CLI process stream as the command's data payload.
   * Only non-multiple string/option args may declare this, once per stream per command.
   * Only the CLI grants streams; MCP rejects `-`, and event/library calls never grant them.
   * Commands must fail with CommandStdioError reason "unavailable" when a grant is absent.
   * Granted stdout is byte-exact without payload redaction; write nothing else to stdout.
   */
  readonly stdio?: "stdin" | "stdout";
}

/**
 * Streams granted only by the CLI. MCP, event, and library invocations never grant them.
 * A command must fail with CommandStdioError reason "unavailable" when a requested stream is absent.
 * Granted stdout is byte-exact, without payload redaction; the command must write nothing else to stdout.
 */
export interface ExecutableCommandStdio {
  readonly stdin?: Stream.Stream<Uint8Array, CommandStdioError>;
  readonly stdout?: (chunk: Uint8Array) => Effect.Effect<void>;
}

export interface ExecutableCommandInput {
  readonly argv: ReadonlyArray<string>;
  readonly parsedArgv: ReadonlyArray<string>;
  readonly flags: Readonly<Record<string, unknown>>;
  readonly args: Readonly<Record<string, unknown>>;
  readonly stdio?: ExecutableCommandStdio;
}

/**
 * Framework-neutral render hook context for plugin/tooling command specs.
 * Carries the validated input, command result, and captured process streams.
 */
export interface ExecutableCommandRenderContext<A = unknown, Input = ExecutableCommandInput> {
  readonly input: Input;
  readonly result: A;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

type ExecutableCommandRender<A, E, R, Input> = {
  bivarianceHack(context: ExecutableCommandRenderContext<A, Input>): Effect.Effect<void, E, R>;
}["bivarianceHack"];

/** Framework-neutral executable command contract implemented by plugin command modules. */
export interface ExecutableCommandSpec<
  A = unknown,
  E = unknown,
  R = unknown,
  Input = ExecutableCommandInput,
> {
  readonly id: string;
  readonly summary?: string;
  readonly namespace: ExecutableCommandNamespace;
  readonly bootstrap: BootstrapLevel;
  /** The CLI owns `yes` (`--yes`/`-y`). Declare it as a plain `type: "boolean"` flag defaulting to false; any other `yes` declaration fails to load. */
  readonly flags?: Readonly<Record<string, ExecutableCommandFlagSpec>>;
  readonly args?: Readonly<Record<string, ExecutableCommandArgSpec>>;
  readonly strict?: boolean;
  /**
   * Declare `destructive: true` when the command can destroy or overwrite
   * durable state. Conditional destruction counts: a `--prune` mode, an import
   * into a non-empty target, or overwriting an existing destination file all
   * qualify, even when a given invocation turns out to delete nothing. This
   * declaration is the single definition of "destructive": it drives the MCP
   * destructive annotation, forbids `mcpAllowed` self-allowance, requires a
   * `yes` confirmation flag, and makes MCP plugin execution ask for
   * confirmation before running. A `yes` flag alone does not make a command
   * destructive (accepting prompt defaults, privileged setup consent, and
   * template approval are not destruction), and neither does the command id.
   * Plugin authors must declare it themselves; a spec without the field is
   * treated as not destructive, so omitting it on a command that deletes or
   * overwrites durable state exposes that command without MCP confirmation.
   */
  readonly destructive?: true;
  /**
   * Declare `"live"` when `run` emits child output to `StreamFrameSink` (from
   * `@lando/sdk/services`) as it runs. The CLI then provides the sink: a terminal
   * shows the output as it arrives, `--format=json` and `--format=ndjson` emit
   * stream frames that end in one `result` frame, and help advertises `ndjson`.
   * MCP delivers the same frames as progress. Read the sink with
   * `Effect.serviceOption` and collect output into the result only when it is
   * absent (`--format=yaml`, a caller that does not stream); `collectExecStream`
   * applies that rule to a provider exec stream.
   */
  readonly streamingMode?: CommandStreamingMode;
  readonly run: (input: Input) => Effect.Effect<A, E, R>;
  readonly resultSchema: Schema.Codec<A, unknown>;
  readonly completion?: {
    bivarianceHack(result: A, input: Input): CommandCompletion;
  }["bivarianceHack"];
  /**
   * Optional post-run render hook for human output. Receives the validated input
   * and result after `run` completes; returns an Effect that performs
   * framework-neutral output. A live command's output already reached the
   * terminal through the sink, so render only what the result carries.
   */
  readonly render?: ExecutableCommandRender<A, E, R, Input>;
  /**
   * Exact secret values to seed RedactionService when encoding the command
   * envelope. Tokens must not be required fields on resultSchema.
   */
  readonly redactionTokens?: {
    bivarianceHack(result: A): ReadonlyArray<string>;
  }["bivarianceHack"];
}

export type ExecutableCommandLoader = () => Promise<ExecutableCommandSpec>;
