import { assertTopLevelAliasesClaimable } from "@lando/engine/operations/reserved-aliases";
import type { BootstrapLevel } from "@lando/engine/runtime/bootstrap";
import type { RuntimeLayerFailure } from "@lando/engine/runtime/runtime-layer-factory";
import type { LandoRuntimeOptions } from "@lando/engine/runtime/runtime-options";
import { assertMcpAllowlistSafe } from "@lando/mcp/allowlist";
import type { ProjectedFailure } from "@lando/sdk/command-result";
import type { CommandInputValidationError, LandoRuntimeBootstrapError } from "@lando/sdk/errors";
import { NotImplementedError } from "@lando/sdk/errors";
import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import type { CommandCompletion, DeprecationNotice, StreamFrameSchema } from "@lando/sdk/schema";
import type { Redactor } from "@lando/sdk/secrets";
import { type Effect, type Layer, type Result, Schema } from "effect";
import type { CliInvocationContext } from "../../runtime/invocation-context";
import type { LandoGenerationRuntime } from "../../runtime/layer";
import { assertHostProxyAllowlistSafe } from "../allowlists/host-proxy";
import { type BugReportContext, type RendererMode, formatBugReport } from "../bug-report";
import {
  type BuiltInCommandMeta,
  type BuiltInEmbeddingExemption,
  type BuiltInUnavailablePlan,
  type LandoAliasSpec,
  type LandoCommandNamespace,
  type LandoHelpGroup,
  type LandoTopLevelAlias,
  resolveTopLevelAliases,
} from "../built-in-command-meta";
import type { CliInvocationSnapshot } from "../command-lifecycle";
import type { DestructivePolicy } from "../destructive-policy";
import type { RenderedResult } from "../diagnostic-report";
import type { HostProxyLandoCall } from "../host-proxy/call-context";
import type { CommandTokens } from "../invocation-parse";
import type { CliOutputSelection } from "../invocation-selections";
import type { RenderContext, StreamOutputFrame } from "../renderer-boundary";
import type { NdjsonReport } from "../renderer-machine-output";
import type { ResultFormat } from "./format-capabilities";

export {
  type BuiltInCommandMeta,
  type BuiltInEmbeddingExemption,
  type BuiltInUnavailablePlan,
  type LandoAliasSpec,
  type LandoCommandNamespace,
  type LandoHelpGroup,
  type LandoTopLevelAlias,
  resolveTopLevelAliases,
} from "../built-in-command-meta";

export interface CompiledCommandInput {
  readonly argv: ReadonlyArray<string>;
  readonly parsedArgv?: ReadonlyArray<string>;
  /** How many positionals precede the `--` the user typed before a command tail; absent when none was typed. */
  readonly separatorAt?: number;
  readonly flags: Record<string, unknown>;
  readonly args: Record<string, unknown>;
  readonly rendererMode?: RendererMode;
  readonly resultFormat?: ResultFormat;
  readonly signal?: AbortSignal;
  readonly hostIo?: "cli";
  readonly context?: CliInvocationContext;
}

export interface BuiltInExecutionContext {
  readonly input: CompiledCommandInput;
  readonly context: CliInvocationContext;
  readonly selections: CliOutputSelection;
  readonly signal?: AbortSignal;
  readonly hostProxy?: HostProxyLandoCall;
  readonly makeRuntime: (options: LandoRuntimeOptions) => Layer.Layer<never, RuntimeLayerFailure>;
}

export interface BuiltInPreparedExecution<A = unknown, E = unknown, R = unknown> {
  readonly operation?: Effect.Effect<A, E, R>;
  readonly layers?: ReadonlyArray<Layer.Any>;
  /** Leaves out the plugins of the app in this directory, even those that are approved. */
  readonly withoutAppPlugins?: true;
  readonly runtime?: Layer.Layer<never, unknown>;
  readonly render?: {
    bivarianceHack(result: A, ctx: RenderContext): RenderedResult;
  }["bivarianceHack"];
  /** Runs once after the command settles, with the exit status it set (none after a broken pipe). Never rejects. */
  readonly finish?: (exitCode: number | undefined) => Promise<void>;
}

export interface BuiltInDispatchContext extends BuiltInExecutionContext {
  readonly spec: LandoCommandSpec;
  readonly tokens: CommandTokens;
  readonly snapshot: CliInvocationSnapshot;
  readonly makeGenerationRuntime: (
    options: LandoRuntimeOptions,
    context?: CliInvocationContext,
  ) => Result.Result<LandoGenerationRuntime, LandoRuntimeBootstrapError>;
  readonly resolveRuntime: (
    commandId: string,
    declaredBootstrap: BootstrapLevel,
    runtime: Layer.Layer<never, RuntimeLayerFailure>,
    context?: CliInvocationContext,
    selections?: CliOutputSelection,
  ) => Layer.Layer<never, RuntimeLayerFailure>;
  readonly formatCommandError: (
    failure: ProjectedFailure,
    commandId: string,
    redactor?: Redactor,
    invocation?: Pick<CliInvocationContext, "env" | "coldConfig" | "io">,
    usage?: boolean,
    rendererMode?: RendererMode,
  ) => string;
}

export interface LandoCommandSpec<A = unknown, E = unknown, R = unknown>
  extends Omit<
    ExecutableCommandSpec<A, E, R, unknown>,
    "namespace" | "render" | "completion" | "streamingMode"
  > {
  readonly namespace: LandoCommandNamespace;
  readonly summary: string;
  readonly description?: string;
  readonly deprecated?: DeprecationNotice;
  /** True only for commands exposed as MCP tools by default; destructive surfaces must not set this. */
  readonly mcpAllowed?: boolean;
  /** True only for commands safe to forward from inside a container via the in-container `lando` shim. */
  readonly hostProxyAllowed?: boolean;
  /** The command can destroy or overwrite durable state, and this is how it gets consent. */
  readonly destructive?: DestructivePolicy;
  /** Explicit online acquisition permits the Downloader to retry transient GET failures. */
  readonly onlineAcquisition?: true;
  /**
   * The result never depends on plugins an app registers: the CLI builds its runtime without app
   * plugin discovery and never promotes its bootstrap (so `notify.commands` does not apply), and
   * MCP runs it in an app-neutral generation, whatever directory the call names.
   */
  readonly appIndependent?: true;
  readonly topLevelAlias?: LandoTopLevelAlias;
  readonly aliases?: ReadonlyArray<LandoAliasSpec>;
  readonly examples?: ReadonlyArray<string>;
  /** Optional USAGE tail after the typeable command name, e.g. `[SERVICE] -- [COMMAND...]`. */
  readonly usage?: string;
  readonly helpGroup?: LandoHelpGroup;
  readonly hidden?: boolean;
  readonly unavailable?: BuiltInUnavailablePlan;
  readonly embeddingExempt?: BuiltInEmbeddingExemption;
  readonly tail?: "none" | "command" | "all";
  readonly positionalService?: true;
  readonly protocolStdout?: true;
  readonly skipBootstrapPromotion?: true;
  /**
   * Set `rendersTable: true` when this command's own `render` produces a table.
   * A command is only ever offered, and only ever accepts, a format it produces.
   */
  readonly rendersTable?: true;
  readonly rendersNdjson?: true;
  /**
   * Present only for commands that stream incremental output (logs/exec/build).
   * Declaring it also offers `--format=ndjson`, the same frames `json` emits.
   */
  readonly streaming?: StreamFrameSchema;
  /** A report command's own `--format=ndjson` frames; the boundary writes them. */
  readonly ndjsonReport?: NdjsonReport<A>;
  readonly streamingMode?: "live" | ((input: unknown) => "live" | undefined);
  readonly streamFrames?: {
    bivarianceHack(result: A): ReadonlyArray<StreamOutputFrame>;
  }["bivarianceHack"];
  /**
   * Core CLI render hook. Omitted from the SDK Effect union and redeclared
   * here so built-in call sites keep `RenderContext` and a plain return.
   */
  readonly render?: {
    bivarianceHack(result: A, input?: unknown, ctx?: RenderContext): RenderedResult;
  }["bivarianceHack"];
  readonly completion?: {
    bivarianceHack(result: A, input: unknown): CommandCompletion;
  }["bivarianceHack"];
  readonly suppressDeprecationDiagnostics?: (input: unknown) => boolean;
  /**
   * The command runs the user's own process in the foreground, so a host SIGINT
   * that interrupted it was the user's deliberate Ctrl+C: human output prints
   * only a fresh line instead of the interruption report. Exit status, machine
   * output, events, warnings, and cleanup failures keep the ordinary report.
   */
  readonly quietInterruption?: true | ((input: unknown) => boolean);
  readonly validateInput?: (input: unknown) => CommandInputValidationError | undefined;
  /** Custom Effect runtime layer builder for commands whose runtime differs from standard bootstrap. */
  readonly buildRuntime?: (ctx: BuiltInExecutionContext) => Layer.Layer<never, unknown> | undefined;
  /** Native CLI pre-execution hook for commands needing host-scoped prep, layers, or per-run render state. */
  readonly prepareExecution?: (
    ctx: BuiltInExecutionContext,
  ) =>
    | Result.Result<BuiltInPreparedExecution<A, E, R>, unknown>
    | Promise<Result.Result<BuiltInPreparedExecution<A, E, R>, unknown>>;
  /** Optional post-formatter for human error reports (e.g. appending install dir on setup failure). */
  readonly formatError?: (
    message: string,
    failure: ProjectedFailure,
    redactor: Redactor,
    rendererMode: RendererMode,
    context: CliInvocationContext | undefined,
  ) => string;
  /** Custom native CLI dispatcher for long-running protocol commands (`meta:mcp`). */
  readonly dispatch?: (ctx: BuiltInDispatchContext) => Promise<void>;
  /**
   * Declares that this command's own `render` produces a genuine product
   * document for one machine format, so the boundary must not replace it with
   * the result envelope.
   */
  readonly documentOutput?: {
    readonly format: "yaml";
    readonly reason: string;
    readonly when?: (input: unknown) => boolean;
  };
}

export type {
  ExecutableCommandInput,
  ExecutableCommandNamespace,
  ExecutableCommandRenderContext,
  ExecutableCommandSpec,
  ExecutableCommandValue,
} from "@lando/sdk/plugins";

export const EmptyResultSchema = Schema.ObjectKeyword;

export class CommandRegistrationError extends Schema.TaggedError<CommandRegistrationError>()(
  "CommandRegistrationError",
  {
    message: Schema.String,
    commandId: Schema.optionalKey(Schema.String),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

export const notImplementedErrorForMeta = (
  meta: Pick<BuiltInCommandMeta, "id" | "unavailable">,
): NotImplementedError => {
  const plan = meta.unavailable;
  if (plan !== undefined) {
    return new NotImplementedError({
      message: `Command ${meta.id} is not implemented. ${plan.summary}`,
      commandId: meta.id,
      remediation: plan.remediation,
    });
  }
  return new NotImplementedError({
    message: `Command ${meta.id} is not implemented.`,
    commandId: meta.id,
    remediation: "This command is not available. Run `lando --help` to see available commands.",
  });
};

export const embeddingExemptErrorForMeta = (
  meta: Pick<BuiltInCommandMeta, "id" | "embeddingExempt" | "unavailable">,
): NotImplementedError => {
  if (meta.embeddingExempt === undefined) return notImplementedErrorForMeta(meta);
  return new NotImplementedError({
    message: `Command ${meta.id} cannot run through an embedded command event. ${meta.embeddingExempt.reason}`,
    commandId: meta.id,
    remediation: meta.embeddingExempt.remediation,
  });
};

export const validateCommandSpec = (spec: {
  readonly id: string;
  readonly resultSchema?: unknown;
  readonly mcpAllowed?: boolean;
  readonly destructive?: DestructivePolicy;
  readonly hostProxyAllowed?: boolean;
  readonly topLevelAlias?: LandoTopLevelAlias;
  readonly aliases?: ReadonlyArray<LandoAliasSpec>;
  readonly helpGroup?: string;
}): void => {
  if (spec.resultSchema === undefined || spec.resultSchema === null) {
    throw new CommandRegistrationError({
      message: `Command ${spec.id} does not declare a resultSchema. Every command must declare the machine-readable shape of its result; use EmptyResultSchema for a command with no payload.`,
      commandId: spec.id,
      remediation: "Add a `resultSchema` to the command spec.",
    });
  }
  if (spec.helpGroup !== undefined && spec.helpGroup !== "common") {
    throw new CommandRegistrationError({
      message: `Command ${spec.id} declares unsupported helpGroup ${JSON.stringify(spec.helpGroup)}. Only "common" is allowed.`,
      commandId: spec.id,
      remediation: 'Set helpGroup to "common" or omit it.',
    });
  }
  assertMcpAllowlistSafe(spec);
  assertHostProxyAllowlistSafe(spec);
  assertTopLevelAliasesClaimable(
    spec.id,
    resolveTopLevelAliases({
      id: spec.id,
      ...(spec.topLevelAlias === undefined ? {} : { topLevelAlias: spec.topLevelAlias }),
      ...(spec.aliases === undefined ? {} : { aliases: spec.aliases }),
    }),
  );
};

export const formatCommandError = (
  input: ProjectedFailure & {
    readonly commandId: string;
    readonly rendererMode: RendererMode;
  },
): string => {
  const context: BugReportContext = { commandId: input.commandId };
  return formatBugReport({
    error: input.error,
    additionalErrors: input.additionalErrors,
    context,
    rendererMode: input.rendererMode,
  });
};

export const extractSpecAbortSignal = (input: unknown): AbortSignal | undefined =>
  typeof input === "object" && input !== null && "signal" in input && input.signal instanceof AbortSignal
    ? input.signal
    : undefined;
