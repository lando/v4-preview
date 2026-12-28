import type { BootstrapLevel } from "@lando/engine/runtime/bootstrap";
import { cliRuntimeOptions, resolveEffectiveCliBootstrap } from "@lando/engine/runtime/cli-options";
import { defaultInterruptSignals } from "@lando/engine/runtime/process-signals";
import type { RendererIO } from "@lando/renderer/io";
import * as RendererOutput from "@lando/renderer/output";
import { writeDiagnosticLine, writeResultLine } from "@lando/renderer/output";
import type { CompletedCommandResult, ProjectedFailure } from "@lando/sdk/command-result";
import type { ConfigError, LandoRuntimeBootstrapError } from "@lando/sdk/errors";
import type { CommandCompletion } from "@lando/sdk/schema";
import type { Redactor } from "@lando/sdk/secrets";
import { collectSensitiveInputTokens } from "@lando/sdk/secrets";
import type { EventService, Renderer } from "@lando/sdk/services";
import { Effect, type Layer, type Schema, type Tracer } from "effect";
import type { CliInvocationContext } from "../runtime/invocation-context";
import { makeLandoRuntime } from "../runtime/layer";
import { type BugReportContext, type RendererMode, formatBugReport } from "./bug-report";
import type { CliInvocationSnapshot } from "./command-lifecycle";
import type { RenderedResult } from "./diagnostic-report";
import { type CliOutputSelection, DEFAULT_CLI_OUTPUT_SELECTION } from "./invocation-selections";
import { withDispatcherSelectionFlags } from "./invocation-summary";
import { landoRenderer } from "./renderer/bundled-renderers";
import { type RenderContext, runWithRendererHandling } from "./renderer-boundary";
import { DEFAULT_RENDERER_MODE } from "./renderer-selection";
import { EmptyResultSchema, type LandoCommandSpec } from "./spec/command-spec";
import { formatFlagDefsForCommand } from "./spec/format-capabilities";

export { emitJsonListModeIfRequested } from "./invocation-selections";
export type { CompiledCommandInput } from "./spec/command-spec";

type CompiledRuntimeFactory = (
  bootstrap: BootstrapLevel,
  context?: CliInvocationContext,
  selections?: CliOutputSelection,
) => Layer.Layer<never, ConfigError | LandoRuntimeBootstrapError>;

const makeCompiledRuntime = (
  bootstrap: BootstrapLevel,
  context?: CliInvocationContext,
  selections: CliOutputSelection = DEFAULT_CLI_OUTPUT_SELECTION,
) =>
  makeLandoRuntime(
    cliRuntimeOptions(
      {
        bootstrap,
        plugins: { policy: "discovery" },
        logLevel: selections.logLevel,
        renderer: selections.rendererMode,
      },
      context?.env,
      context?.coldConfig,
    ),
  );

export const commandErrorMessage = (
  failure: ProjectedFailure,
  commandId = "cli:unknown",
  redactor?: Redactor,
  invocation?: Pick<CliInvocationContext, "env" | "coldConfig" | "io">,
  usage = false,
  rendererMode: RendererMode = DEFAULT_RENDERER_MODE,
): string => {
  const context: BugReportContext = { commandId, coldConfig: invocation?.coldConfig };
  return formatBugReport({
    ...failure,
    context,
    rendererMode,
    ...(redactor === undefined ? {} : { redactor }),
    ...(invocation === undefined ? {} : { hostEnv: invocation.env, io: invocation.io }),
    ...(usage ? { usage } : {}),
  });
};

export const emitResultLine = (
  text: string,
  context?: CliInvocationContext,
  rendererMode: RendererMode = DEFAULT_RENDERER_MODE,
): Promise<void> =>
  Effect.runPromise(
    writeResultLine(text).pipe(
      Effect.provide(RendererOutput.layerServiceForMode(rendererMode, landoRenderer, context?.io)),
    ),
  );

export const emitDiagnosticLine = (
  text: string,
  context?: CliInvocationContext,
  rendererMode: RendererMode = DEFAULT_RENDERER_MODE,
): Promise<void> =>
  Effect.runPromise(
    writeDiagnosticLine(text).pipe(
      Effect.provide(RendererOutput.layerServiceForMode(rendererMode, landoRenderer, context?.io)),
    ),
  );

export const resolveCompiledCommandRuntime = <ROut, E, RIn>(
  commandId: string,
  declaredBootstrap: BootstrapLevel,
  runtime: Layer.Layer<ROut, E, RIn>,
  runtimeForBootstrap: CompiledRuntimeFactory = makeCompiledRuntime,
  context?: CliInvocationContext,
  selections?: CliOutputSelection,
) => {
  const effectiveBootstrap = resolveEffectiveCliBootstrap(
    commandId,
    declaredBootstrap,
    context?.env,
    context?.coldConfig,
  );
  return effectiveBootstrap === declaredBootstrap
    ? runtime
    : runtimeForBootstrap(effectiveBootstrap, context, selections);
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

export interface RunCompiledCommandOptions<A, R> {
  readonly commandId?: string;
  readonly spec?: LandoCommandSpec;
  readonly selections?: CliOutputSelection;
  readonly invocation?: CliInvocationSnapshot;
  /** True when the caller already built a command-specific runtime layer that must not be promoted. */
  readonly customRuntime?: boolean;
  readonly deprecationWarnings?: boolean;
  readonly suppressDeprecationDiagnostics?: boolean;
  readonly quietInterruption?: boolean;
  readonly completion?: (value: A) => CommandCompletion;
  readonly renderEffect?: (completed: CompletedCommandResult<A>) => Effect.Effect<void, unknown, R>;
  readonly failureExitCode?: (error: unknown) => number | undefined;
  readonly formatError?: LandoCommandSpec["formatError"];
  readonly resultSchema?: Schema.Codec<unknown, unknown>;
  readonly redactionTokens?: (value: A) => ReadonlyArray<string>;
  readonly extraRedactionTokens?: ReadonlyArray<string>;
  readonly streamingMode?: "live";
  readonly preCommand?: boolean;
  /** A pre-command usage failure: exits 2 and the human report omits log locations. */
  readonly usage?: boolean;
  readonly payloadStdout?: boolean;
  readonly io?: RendererIO;
  readonly context?: CliInvocationContext;
  /** Observes the exit status; defaults to the context's own. */
  readonly setExitCode?: (code: number) => void;
  readonly runtimeForBootstrap?: CompiledRuntimeFactory;
  readonly tracer?: Tracer.Tracer;
  readonly signal?: AbortSignal;
}

export const runCompiledCommand = <A, E, R, RE>(
  operation: Effect.Effect<A, E, R>,
  runtime: Layer.Layer<Exclude<R, EventService | Renderer>, RE>,
  render: (value: A, ctx: RenderContext) => RenderedResult,
  options: RunCompiledCommandOptions<A, R> = {},
): Promise<void> => {
  const selections = options.selections ?? DEFAULT_CLI_OUTPUT_SELECTION;
  const spec = options.spec;
  const commandId = options.commandId ?? spec?.id ?? options.invocation?.commandId ?? "cli:unknown";
  const resultFormat = selections.resultFormat;
  const rendererMode = selections.rendererMode;
  const baseInvocation = options.invocation;
  const flagDefinitions =
    baseInvocation?.flagDefinitions ?? (spec === undefined ? undefined : formatFlagDefsForCommand(spec));
  const argDefinitions = baseInvocation?.argDefinitions ?? spec?.args;
  const invocation =
    baseInvocation === undefined
      ? undefined
      : {
          ...(options.selections === undefined
            ? baseInvocation
            : withDispatcherSelectionFlags(baseInvocation, options.selections)),
          ...(flagDefinitions === undefined ? {} : { flagDefinitions }),
          ...(argDefinitions === undefined ? {} : { argDefinitions }),
        };
  const sensitiveFlagTokens = [
    ...(options.extraRedactionTokens ?? []),
    ...(invocation === undefined
      ? []
      : [
          ...collectSensitiveInputTokens(invocation.flags, invocation.flagDefinitions),
          ...collectSensitiveInputTokens(invocation.args, invocation.argDefinitions),
        ]),
  ];

  const effectiveRuntime =
    options.preCommand === true ||
    options.customRuntime === true ||
    spec?.bootstrap === undefined ||
    spec.skipBootstrapPromotion === true ||
    // Promotion builds the `commands` tier, which discovers the app in the directory.
    spec.appIndependent === true
      ? runtime
      : resolveCompiledCommandRuntime(
          commandId,
          spec.bootstrap,
          runtime,
          options.runtimeForBootstrap,
          options.context,
          selections,
        );

  const redactionTokens = options.redactionTokens ?? spec?.redactionTokens;
  const specCompletion = spec?.completion;
  const completion =
    options.completion ??
    (specCompletion === undefined ? undefined : (value: A) => specCompletion(value, invocation));
  const { projectResultKeys, jqExpression } = selections;
  // A command-owned document survives only on a plain success: --jq and
  // --json=<keys> select inside the envelope, so they take the envelope path.
  const documentOutput =
    spec?.documentOutput?.format === resultFormat &&
    (spec.documentOutput.when?.(invocation) ?? true) &&
    projectResultKeys === undefined &&
    jqExpression === undefined;

  const customFormatError = options.formatError ?? spec?.formatError;
  return runWithRendererHandling(operation, {
    ...(options.context === undefined ? {} : { context: options.context }),
    runtime: effectiveRuntime as Layer.Layer<
      Exclude<R, EventService | Renderer>,
      RE | ConfigError | LandoRuntimeBootstrapError
    >,
    rendererMode,
    resultFormat,
    command: commandId,
    ...(options.preCommand !== true && invocation !== undefined ? { invocation } : {}),
    resultSchema: options.resultSchema ?? spec?.resultSchema ?? EmptyResultSchema,
    ...(options.preCommand === true ? {} : compiledCommandTransportOptions(spec, options.streamingMode)),
    ...(redactionTokens === undefined ? {} : { redactionTokens }),
    ...(sensitiveFlagTokens.length === 0 ? {} : { extraRedactionTokens: sensitiveFlagTokens }),
    ...(projectResultKeys === undefined ? {} : { projectResultKeys }),
    ...(jqExpression === undefined ? {} : { jqExpression }),
    ...(documentOutput ? { documentOutput: true } : {}),
    deprecationWarnings: selections.deprecationWarnings && options.deprecationWarnings !== false,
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
    ...(options.setExitCode === undefined ? {} : { setExitCode: options.setExitCode }),
    ...(options.payloadStdout === true ? { payloadStdout: true } : {}),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.tracer === undefined ? {} : { tracer: options.tracer }),
    ...(selections.trace === undefined ? {} : { trace: selections.trace }),
    render,
    formatError: (failure, redactor) => {
      const message = commandErrorMessage(
        failure,
        commandId,
        redactor,
        options.context,
        options.usage === true,
        rendererMode,
      );
      return customFormatError === undefined
        ? message
        : customFormatError(message, failure, redactor, rendererMode, options.context);
    },
    formatErrorAlreadyRedacted: true,
  });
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
