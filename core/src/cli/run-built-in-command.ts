import { RoutedProjectApprovals } from "@lando/engine/project-approval/store";
import { cliRuntimeOptions } from "@lando/engine/runtime/cli-options";
import type { ConfigError, LandoRuntimeBootstrapError } from "@lando/sdk/errors";
import { Effect, Layer, Result } from "effect";
import { type CliInvocationContext, processInvocationContext } from "../runtime/invocation-context";
import { makeLandoGenerationRuntime, makeLandoRuntime } from "../runtime/layer";
import type { BuiltInCommandEntry } from "./built-in-command-registry";
import {
  compiledCommandInputFromArgv,
  createInvocationSnapshot,
  flagDefinitionsForCommand,
} from "./command-input";
import type { CliInvocationSnapshot } from "./command-lifecycle";
import { valueFileDebug } from "./commands/config-value-file";
import {
  commandErrorMessage,
  resolveCompiledCommandRuntime,
  runCompiledCommand,
  runWithProcessAbortSignal,
} from "./compiled-runtime";
import { type HostProxyLandoCall, withHostProxyCall } from "./host-proxy/call-context";
import type { CommandTokens } from "./invocation-parse";
import { type CliOutputSelection, DEFAULT_CLI_OUTPUT_SELECTION } from "./invocation-selections";
import type { CompiledCommandInput, LandoCommandSpec } from "./spec/command-spec";

export const compiledCommandOptionsFromSpec = (spec: LandoCommandSpec, input: unknown) => {
  const completion = spec.completion;
  const streamingMode =
    typeof spec.streamingMode === "function" ? spec.streamingMode(input) : spec.streamingMode;
  return {
    ...(streamingMode === undefined ? {} : { streamingMode }),
    suppressDeprecationDiagnostics: spec.suppressDeprecationDiagnostics?.(input) === true,
    quietInterruption: spec.quietInterruption === true || spec.quietInterruption?.(input) === true,
    ...(completion === undefined ? {} : { completion: (result: unknown) => completion(result, input) }),
  };
};

export interface RunBuiltInCommandOptions {
  readonly signal?: AbortSignal;
  readonly hostProxy?: HostProxyLandoCall;
  readonly context?: CliInvocationContext;
  readonly selections?: CliOutputSelection;
  /** Pre-parsed input from the single-pass dispatcher parser; parsed here if omitted. */
  readonly input?: CompiledCommandInput;
  readonly snapshot?: CliInvocationSnapshot;
}

export const runBuiltInCommand = (
  entry: BuiltInCommandEntry,
  tokens: CommandTokens,
  options: RunBuiltInCommandOptions = {},
): Promise<void> => {
  const { signal: parentSignal, hostProxy } = options;
  if (parentSignal?.aborted) return Promise.resolve();
  const selections = options.selections ?? DEFAULT_CLI_OUTPUT_SELECTION;
  const context = options.context ?? processInvocationContext();

  return runWithProcessAbortSignal(
    async (signal) => {
      const spec = await entry.load();
      // TEMPORARY value-file diagnostic (see valueFileDebug in
      // commands/config-value-file.ts).
      valueFileDebug("spec-loaded", `command=${spec.id} bootstrap=${spec.bootstrap ?? "none"}`);
      const baseInput =
        options.input ??
        compiledCommandInputFromArgv(spec.id, tokens.argv, {
          tokens,
          signal,
          context,
          rendererMode: selections.rendererMode,
          resultFormat: selections.resultFormat,
        });
      const input: CompiledCommandInput = baseInput.signal === signal ? baseInput : { ...baseInput, signal };
      const snapshot =
        options.snapshot ??
        createInvocationSnapshot(spec.id, input, context, {
          flagDefinitions: flagDefinitionsForCommand(spec),
          ...(spec.args === undefined ? {} : { argDefinitions: spec.args }),
        });

      const inputError = spec.validateInput?.(input);
      if (inputError !== undefined) {
        return runCompiledCommand(Effect.fail(inputError), Layer.empty, () => undefined, {
          commandId: spec.id,
          spec,
          selections,
          invocation: snapshot,
          preCommand: true,
          usage: true,
          signal,
          context,
        });
      }

      const makeRuntime = (runtimeOptions: Parameters<typeof makeLandoRuntime>[0]) =>
        makeLandoRuntime(runtimeOptions) as Layer.Layer<never, ConfigError | LandoRuntimeBootstrapError>;

      const executionContext = {
        input,
        context,
        selections,
        signal,
        makeRuntime,
        ...(hostProxy === undefined ? {} : { hostProxy }),
      };

      if (spec.dispatch !== undefined) {
        return spec.dispatch({
          ...executionContext,
          spec,
          tokens,
          snapshot,
          makeGenerationRuntime: makeLandoGenerationRuntime,
          resolveRuntime: (commandId, declaredBootstrap, baseRuntime, ctx, sel) =>
            resolveCompiledCommandRuntime(
              commandId,
              declaredBootstrap,
              baseRuntime,
              undefined,
              ctx,
              sel,
            ) as Layer.Layer<never, ConfigError | LandoRuntimeBootstrapError>,
          formatCommandError: commandErrorMessage,
        });
      }

      const preparedResult =
        spec.prepareExecution === undefined ? undefined : await spec.prepareExecution(executionContext);
      if (preparedResult !== undefined && Result.isFailure(preparedResult)) {
        return runCompiledCommand(Effect.fail(preparedResult.failure), Layer.empty, () => undefined, {
          commandId: spec.id,
          spec,
          selections,
          invocation: snapshot,
          context,
          signal,
        });
      }
      const prepared = preparedResult?.success;
      const customLayer = prepared?.runtime ?? spec.buildRuntime?.(executionContext);
      const runtime = (customLayer ??
        makeLandoRuntime(
          cliRuntimeOptions(
            {
              bootstrap: spec.bootstrap,
              logLevel: selections.logLevel,
              renderer: selections.rendererMode,
              plugins: {
                policy: "discovery",
                // An app-independent command never discovers the app in its directory.
                ...(spec.appIndependent === true ? { discovery: { app: false } } : {}),
                ...(prepared?.layers === undefined ? {} : { layers: prepared.layers }),
              },
            },
            context.env,
            context.coldConfig,
          ),
        )) as Layer.Layer<unknown, ConfigError | LandoRuntimeBootstrapError>;

      // TEMPORARY value-file diagnostic (see valueFileDebug): the layer is
      // constructed here but only built inside runCompiledCommand below, so
      // this line plus spec-run-entry bracket the actual runtime build.
      valueFileDebug(
        "runtime-layer-constructed",
        `command=${spec.id} bootstrap=${spec.bootstrap ?? "none"} custom=${customLayer === undefined ? "no" : "yes"}`,
      );
      const command = prepared?.operation ?? spec.run(input);
      const baseOperation =
        context.heldProjectApprovals === undefined
          ? command
          : command.pipe(Effect.provideService(RoutedProjectApprovals, context.heldProjectApprovals.entries));
      const operation =
        hostProxy === undefined ? baseOperation : withHostProxyCall(baseOperation, hostProxy, spec.id);
      const render = prepared?.render ?? ((result: unknown, ctx) => spec.render?.(result, input, ctx));
      const finish = prepared?.finish;
      let exitCode: number | undefined;

      try {
        // TEMPORARY value-file diagnostic (see valueFileDebug).
        valueFileDebug("compiled-command-start", `command=${spec.id}`);
        await runCompiledCommand(operation, runtime, render, {
          ...compiledCommandOptionsFromSpec(spec, input),
          commandId: spec.id,
          spec,
          selections,
          invocation: snapshot,
          customRuntime: customLayer !== undefined,
          signal,
          context,
          ...(finish === undefined
            ? {}
            : {
                setExitCode: (code: number) => {
                  exitCode = code;
                  context.setExitCode(code);
                },
              }),
        });
        // TEMPORARY value-file diagnostic (see valueFileDebug).
        valueFileDebug("compiled-command-end", `command=${spec.id}`);
      } finally {
        await finish?.(exitCode);
        // TEMPORARY value-file diagnostic (see valueFileDebug).
        valueFileDebug("run-built-in-command-end", `command=${spec.id}`);
      }
    },
    parentSignal === undefined ? {} : { signal: parentSignal },
  );
};
