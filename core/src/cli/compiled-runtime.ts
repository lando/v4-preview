import type { BootstrapLevel } from "@lando/engine/runtime/bootstrap";
import { cliRuntimeOptions, resolveEffectiveCliBootstrap } from "@lando/engine/runtime/cli-options";
import { defaultInterruptSignals } from "@lando/engine/runtime/process-signals";
import type { RendererIO } from "@lando/renderer/io";
import type { CompletedCommandResult } from "@lando/sdk/command-result";
import type { ConfigError, LandoRuntimeBootstrapError } from "@lando/sdk/errors";
import type { CommandCompletion } from "@lando/sdk/schema";
import type { EventService, Renderer } from "@lando/sdk/services";
import type { Effect, Layer, Schema, Tracer } from "effect";
import type { CliInvocationContext } from "../runtime/invocation-context";
import { makeLandoRuntime } from "../runtime/layer";
import { withCommandTracing } from "./command-tracing";
import { landoSpecForId } from "./compiled-argv";
import {
  activeCommandId,
  activeDeprecationWarnings,
  activeJq,
  activeProjectResultKeys,
  activeResultFormat,
  commandErrorMessage,
  getActiveCommandInvocation,
} from "./compiled-session";
import type { RenderedResult } from "./diagnostic-report";
import { type RenderContext, runWithRendererHandling } from "./renderer-boundary";
import { activeRendererMode } from "./renderer-mode-state";
import { EmptyResultSchema, type LandoCommandSpec } from "./spec/command-base";
import { activeTrace } from "./trace-selection";

type CompiledRuntimeFactory = (
  bootstrap: BootstrapLevel,
  context?: CliInvocationContext,
) => ReturnType<typeof makeLandoRuntime>;

const makeCompiledRuntime = (bootstrap: BootstrapLevel, context?: CliInvocationContext) =>
  makeLandoRuntime(
    cliRuntimeOptions({ bootstrap, plugins: { policy: "discovery" } }, context?.env, context?.coldConfig),
  );

export {
  type CompiledCommandInput,
  type JsonControl,
  activeCommandId,
  activeDeprecationWarnings,
  activeJq,
  activeJsonControl,
  activeProjectResultKeys,
  activeResultFormat,
  beginNestedCommandInvocation,
  clearActiveCommandInvocation,
  commandErrorMessage,
  emitDiagnosticLine,
  emitJsonListModeIfRequested,
  emitResultLine,
  getActiveCommandInvocation,
  resetActiveCommandInvocation,
  setActiveCommandId,
  setActiveCommandInvocation,
  setActiveDeprecationWarnings,
  setActiveJq,
  setActiveJsonControl,
  setActiveResultFormat,
} from "./compiled-session";
export { activeRendererMode, setActiveRendererMode } from "./renderer-mode-state";

export const resolveCompiledCommandRuntime = <ROut, E, RIn>(
  commandId: string,
  declaredBootstrap: BootstrapLevel,
  runtime: Layer.Layer<ROut, E, RIn>,
  runtimeForBootstrap: CompiledRuntimeFactory = makeCompiledRuntime,
  context?: CliInvocationContext,
) => {
  const invocation = getActiveCommandInvocation();
  if (
    commandId === "meta:update" &&
    invocation?.commandId === commandId &&
    invocation.flags["dry-run"] === true
  ) {
    return makeLandoRuntime(
      cliRuntimeOptions(
        {
          bootstrap: "plugins",
          plugins: { policy: "bundled-only" },
          telemetry: false,
        },
        context?.env,
        context?.coldConfig,
      ),
    );
  }
  const effectiveBootstrap = resolveEffectiveCliBootstrap(
    commandId,
    declaredBootstrap,
    context?.env,
    context?.coldConfig,
  );
  return effectiveBootstrap === declaredBootstrap
    ? runtime
    : runtimeForBootstrap(effectiveBootstrap, context);
};

export const compiledCommandTransportOptions = (
  spec: LandoCommandSpec | undefined,
  streamingMode: "live" | undefined,
) => ({
  ...(spec?.streaming === undefined ? {} : { streaming: spec.streaming }),
  ...(streamingMode === undefined ? {} : { streamingMode }),
  ...(spec?.streamFrames === undefined ? {} : { streamFrames: spec.streamFrames }),
  ...(spec?.ndjsonReport === undefined ? {} : { ndjsonReport: spec.ndjsonReport }),
});

export const runCompiledCommand = <A, E, R, RE>(
  operation: Effect.Effect<A, E, R>,
  runtime: Layer.Layer<Exclude<R, EventService | Renderer>, RE>,
  render: (value: A, ctx: RenderContext) => RenderedResult,
  options: {
    readonly deprecationWarnings?: boolean;
    readonly suppressDeprecationDiagnostics?: boolean;
    readonly quietInterruption?: boolean;
    readonly completion?: (value: A) => CommandCompletion;
    readonly renderEffect?: (completed: CompletedCommandResult<A>) => Effect.Effect<void, unknown, R>;
    readonly failureExitCode?: (error: unknown) => number | undefined;
    readonly resultSchema?: Schema.Codec<unknown, unknown>;
    readonly redactionTokens?: (value: A) => ReadonlyArray<string>;
    readonly streamingMode?: "live";
    readonly preCommand?: boolean;
    /** A pre-command usage failure: exits 2 and the human report omits log locations. */
    readonly usage?: boolean;
    readonly payloadStdout?: boolean;
    readonly io?: RendererIO;
    readonly context?: CliInvocationContext;
    readonly runtimeForBootstrap?: CompiledRuntimeFactory;
    readonly tracer?: Tracer.Tracer;
    readonly signal?: AbortSignal;
  } = {},
): Promise<void> => {
  const commandId = activeCommandId();
  const resultFormat = activeResultFormat();
  const spec = landoSpecForId(commandId);
  const effectiveRuntime =
    options.preCommand === true ||
    spec?.bootstrap === undefined ||
    commandId === "meta:config" ||
    commandId === "meta:doctor" ||
    commandId === "meta:uninstall"
      ? runtime
      : resolveCompiledCommandRuntime(
          commandId,
          spec.bootstrap,
          runtime,
          options.runtimeForBootstrap,
          options.context,
        );
  const redactionTokens = options.redactionTokens ?? spec?.redactionTokens;
  const specCompletion = spec?.completion;
  const completion =
    options.completion ??
    (specCompletion === undefined
      ? undefined
      : (value: A) => specCompletion(value, getActiveCommandInvocation()));
  const invocation = getActiveCommandInvocation();
  const projectResultKeys = activeProjectResultKeys();
  const jqExpression = activeJq();
  // A command-owned document survives only on a plain success: --jq and
  // --json=<keys> select inside the envelope, so they take the envelope path.
  const documentOutput =
    spec?.documentOutput?.format === resultFormat &&
    (spec.documentOutput.when?.(invocation) ?? true) &&
    projectResultKeys === undefined &&
    jqExpression === undefined;
  const rendererOptions = {
    ...(options.context === undefined ? {} : { context: options.context }),
    runtime: effectiveRuntime as Layer.Layer<
      Exclude<R, EventService | Renderer>,
      RE | ConfigError | LandoRuntimeBootstrapError
    >,
    rendererMode: activeRendererMode(),
    // Under --format=ndjson, a pre-command failure is one stream result frame, so ndjson passes through.
    resultFormat,
    command: commandId,
    ...(options.preCommand !== true && invocation !== undefined ? { invocation } : {}),
    resultSchema: options.resultSchema ?? spec?.resultSchema ?? EmptyResultSchema,
    ...(options.preCommand === true ? {} : compiledCommandTransportOptions(spec, options.streamingMode)),
    ...(redactionTokens === undefined ? {} : { redactionTokens }),
    ...(projectResultKeys === undefined ? {} : { projectResultKeys }),
    ...(jqExpression === undefined ? {} : { jqExpression }),
    ...(documentOutput ? { documentOutput: true } : {}),
    deprecationWarnings: activeDeprecationWarnings() && options.deprecationWarnings !== false,
    suppressDeprecationDiagnostics: options.suppressDeprecationDiagnostics === true,
    quietInterruption: options.quietInterruption === true,
    ...(completion === undefined ? {} : { completion }),
    ...(options.renderEffect === undefined ? {} : { renderEffect: options.renderEffect }),
    ...(options.failureExitCode !== undefined
      ? { failureExitCode: options.failureExitCode }
      : options.usage === true
        ? { failureExitCode: () => 2 }
        : {}),
    ...(options.io === undefined ? {} : { io: options.io }),
    ...(options.payloadStdout === true ? { payloadStdout: true } : {}),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    render,
    formatError: (
      failure: import("@lando/sdk/command-result").ProjectedFailure,
      redactor: import("@lando/sdk/secrets").Redactor,
    ) => commandErrorMessage(failure, commandId, redactor, options.context, options.usage === true),
    formatErrorAlreadyRedacted: true,
    ...(options.tracer === undefined ? {} : { tracer: options.tracer }),
  };
  const selection = activeTrace();
  if (options.tracer === undefined && selection?.enabled === true) {
    return withCommandTracing(
      selection,
      (capture, redactionTokens) =>
        runWithRendererHandling(operation, {
          ...rendererOptions,
          tracer: capture.tracer,
          traceCapture: capture,
          traceDisplay: selection.display,
          sourceEnv: selection.env,
          extraRedactionTokens: redactionTokens,
        }),
      invocation?.flags,
    );
  }
  return runWithRendererHandling(operation, rendererOptions);
};

export const runWithProcessAbortSignal = async (
  run: (signal: AbortSignal) => Promise<void>,
  options: { readonly signal?: AbortSignal } = {},
): Promise<void> => {
  if (options.signal !== undefined) {
    if (!options.signal.aborted) await run(options.signal);
    return;
  }
  const controller = new AbortController();
  const handlers = defaultInterruptSignals().map((signal) => {
    const abort = () => controller.abort(signal);
    (process as NodeJS.EventEmitter).on(signal, abort);
    return { signal, abort };
  });
  try {
    await run(controller.signal);
  } finally {
    for (const { signal, abort } of handlers) (process as NodeJS.EventEmitter).off(signal, abort);
  }
};
