import { cliRuntimeOptions } from "@lando/engine/runtime/cli-options";
import { discoveryCwd } from "@lando/landofile/operation-discovery";
import { RedactionService } from "@lando/redaction/service";
import type { RendererIO } from "@lando/renderer/io";
import { resolveCommandCompletion } from "@lando/sdk/command-result";
import type {
  CommandConfirmationError,
  CommandInputValidationError,
  CommandStdioError,
  ConfigError,
  LandoRuntimeBootstrapError,
  MalformedCliFlagValueError,
  UnknownCliFlagError,
} from "@lando/sdk/errors";
import type { ExecutableCommandInput, ExecutableCommandSpec } from "@lando/sdk/plugins";
import type { DeprecationNotice } from "@lando/sdk/schema";
import { collectSensitiveInputTokens } from "@lando/sdk/secrets";
import { type CommandConfirmation, DeprecationService, Renderer } from "@lando/sdk/services";
import { DateTime, Effect, Layer, Option } from "effect";
import type { CliInvocationContext } from "../runtime/invocation-context";
import { CliInvocation } from "../runtime/invocation-context";
import { makeLandoRuntime } from "../runtime/layer";
import { commandDescriptorNotice } from "./command-catalog";
import { commandRequestsPayloadStdout, createInvocationSnapshot } from "./command-input";
import { CommandPayloadStdout } from "./command-payload-stdout";
import {
  type CommandStdioStdin,
  commandStdioRequest,
  commandStdioRequestError,
  grantCommandStdio,
} from "./command-stdio";
import {
  emitJsonListModeIfRequested,
  runCompiledCommand,
  runWithProcessAbortSignal,
} from "./compiled-runtime";
import type { DestructivePolicy } from "./destructive-policy";
import { validateEventCommandInput } from "./event-command-input";
import type { ResolvedPluginCommandSpec } from "./event-command-target";
import { renderPluginHumanResult } from "./human-result-render";
import { type CommandTokens, specOwnerPolicy, splitCommandTokens } from "./invocation-parse";
import {
  type CliOutputSelection,
  DEFAULT_CLI_OUTPUT_SELECTION,
  rejectUnsupportedResultFormat,
} from "./invocation-selections";
import {
  type PluginCommandCatalog,
  type PluginCommandRow,
  createPluginCommandCatalog,
} from "./plugin-command-catalog";
import type { PluginCommandDiagnostic } from "./plugin-command-diagnostic";
import { withPluginCommandState } from "./plugin-command-state";
import { pluginFlagDefinitions } from "./plugin-flag-definitions";
import { withPluginInvocationConsent } from "./plugin-invocation-consent";
import { pluginOwnedCliFlagError, pluginOwnedCommandInputFromArgv } from "./plugin-owned-command-input";
import { withRunOutput } from "./run-output";
import { isUnattendedOutput } from "./unattended-run";

export { pluginFlagDefinitions } from "./plugin-flag-definitions";
export {
  pluginCommandHelpPage,
  pluginOwnedCliFlagError,
  pluginOwnedCommandInputFromArgv,
} from "./plugin-owned-command-input";

const PLUGIN_OWNED_COMMAND_ID = /^[a-z][a-z0-9-]*(:[a-z][a-z0-9-]*)+$/u;

export const isPluginOwnedCommandId = (token: string): boolean => PLUGIN_OWNED_COMMAND_ID.test(token);

export interface RunPluginOwnedCommandOptions {
  readonly pluginName?: string;
  readonly context?: CliInvocationContext;
  readonly io?: RendererIO;
  readonly stdin?: CommandStdioStdin;
  readonly signal?: AbortSignal;
  readonly selections?: CliOutputSelection;
  readonly deprecation?: { readonly id: string; readonly notice: DeprecationNotice };
}

export interface PluginOwnedCommandEffectOptions {
  readonly pluginName?: string;
  readonly stdin?: CommandStdioStdin;
  readonly stdinStream?: ReadableStream<Uint8Array>;
  readonly stdoutIsTTY?: boolean;
  readonly stdinIsTTY?: boolean;
  readonly resultFormat?: import("./format-flags").ResultFormat;
  readonly rendererMode?: import("./renderer-selection").RendererMode;
}

type PluginOwnedRuntime = Layer.Layer<unknown, ConfigError | LandoRuntimeBootstrapError>;

const defaultPluginRuntime = (
  bootstrap: ExecutableCommandSpec["bootstrap"],
  cwd: string,
  selections: CliOutputSelection,
  context?: CliInvocationContext,
): PluginOwnedRuntime =>
  makeLandoRuntime(
    cliRuntimeOptions(
      {
        bootstrap,
        cwd,
        logLevel: selections.logLevel,
        renderer: selections.rendererMode,
        plugins: { policy: "discovery" },
      },
      context?.env,
      context?.coldConfig,
    ),
  ) as PluginOwnedRuntime;

const compiledPluginOptions = (spec: ExecutableCommandSpec, options: RunPluginOwnedCommandOptions) => ({
  ...(options.context === undefined ? {} : { context: options.context }),
  resultSchema: spec.resultSchema,
  // A live command gets the boundary's StreamFrameSink, exactly as a live built-in does.
  ...(spec.streamingMode === undefined ? {} : { streamingMode: spec.streamingMode }),
  ...(options.io === undefined ? {} : { io: options.io }),
  ...(spec.redactionTokens === undefined
    ? {}
    : { redactionTokens: (result: unknown) => spec.redactionTokens?.(result) ?? [] }),
});

type InvokedPluginCommand<A, E, R> = Pick<
  ExecutableCommandSpec<A, E, R>,
  "id" | "summary" | "flags" | "args" | "run"
> & {
  readonly bootstrap?: ExecutableCommandSpec<A, E, R>["bootstrap"];
  readonly destructive?: DestructivePolicy;
};

const collectPluginOwnedSensitiveTokens = (
  spec: Pick<ExecutableCommandSpec, "flags" | "args">,
  parsed: Pick<ExecutableCommandInput, "flags" | "args">,
): ReadonlyArray<string> => [
  ...collectSensitiveInputTokens(parsed.flags, spec.flags),
  ...collectSensitiveInputTokens(parsed.args, spec.args),
];

const withGrantedStdio = Effect.fnUntraced(function* <A, E, R>(
  spec: InvokedPluginCommand<A, E, R>,
  input: ExecutableCommandInput,
  {
    pluginName,
    redactionTokens,
    ...grantOptions
  }: PluginOwnedCommandEffectOptions & {
    readonly redactionTokens?: readonly string[];
  },
): Effect.fn.Return<
  A,
  E | CommandConfirmationError | CommandStdioError,
  Exclude<R, CommandConfirmation> | Renderer
> {
  const renderer = yield* Renderer;
  const payloadStdout = yield* Effect.serviceOption(CommandPayloadStdout);
  // Capture base stdout before the redacted wrapper so granted payload bytes stay exact.
  const baseStdout = payloadStdout._tag === "Some" ? payloadStdout.value : renderer.output.stdout;
  const request = commandStdioRequest(spec, input.args);
  const resultFormat = grantOptions.resultFormat ?? "text";
  const rendererMode = grantOptions.rendererMode ?? "lando";
  const stdio = yield* grantCommandStdio({
    ...grantOptions,
    command: spec.id,
    request,
    baseStdout,
    stdoutIsTTY: grantOptions.stdoutIsTTY === true,
    stdinIsTTY: grantOptions.stdinIsTTY === true,
    resultFormat,
    rendererMode,
  });
  const grantedInput: ExecutableCommandInput = stdio === undefined ? input : { ...input, stdio };
  // A question needs a person: human output, outside CI, with a stdin the
  // command does not read as data.
  // The interaction service still requires a terminal for the question and its answer.
  const canAsk = !(yield* isUnattendedOutput(resultFormat));
  const invoke =
    pluginName === undefined
      ? () => spec.run(grantedInput)
      : () => withPluginCommandState(pluginName, spec.run(grantedInput), spec.bootstrap);
  return yield* withRunOutput(
    withPluginInvocationConsent(invoke, {
      command: spec,
      flags: input.flags,
      canAsk,
      stdinIsData: request.stdin === true,
      redactionTokens: collectPluginOwnedSensitiveTokens(spec, input),
    }),
    redactionTokens === undefined ? {} : { redactionTokens },
  );
});

export const pluginOwnedCommandEffect = <A, E, R>(
  spec: Pick<
    ExecutableCommandSpec<A, E, R>,
    "id" | "summary" | "flags" | "args" | "strict" | "run" | "render" | "redactionTokens" | "completion"
  > & {
    readonly bootstrap?: ExecutableCommandSpec<A, E, R>["bootstrap"];
    readonly resultSchema?: ExecutableCommandSpec<A, E, R>["resultSchema"];
    readonly destructive?: DestructivePolicy;
  },
  argv: ReadonlyArray<string>,
  renderResult: boolean,
  options: PluginOwnedCommandEffectOptions = {},
): Effect.Effect<
  A,
  | E
  | CommandConfirmationError
  | CommandInputValidationError
  | MalformedCliFlagValueError
  | UnknownCliFlagError
  | CommandStdioError,
  R | Renderer
> => {
  const tokens = splitCommandTokensForStandalone(spec, argv);
  const parsed = pluginOwnedCommandInputFromArgv(spec, tokens, options.resultFormat);
  const sensitiveInputTokens = collectPluginOwnedSensitiveTokens(spec, parsed);
  const registerSensitive =
    sensitiveInputTokens.length === 0
      ? Effect.void
      : Effect.serviceOption(RedactionService).pipe(
          Effect.flatMap((service) =>
            Option.isSome(service) ? service.value.registerValues(sensitiveInputTokens) : Effect.void,
          ),
        );
  const flagError = pluginOwnedCliFlagError(spec, tokens);
  if (flagError !== undefined) return registerSensitive.pipe(Effect.andThen(Effect.fail(flagError)));
  return registerSensitive.pipe(
    Effect.andThen(validateEventCommandInput(spec, parsed)),
    Effect.flatMap((input) =>
      withGrantedStdio(spec, input, { ...options, redactionTokens: sensitiveInputTokens }).pipe(
        Effect.tap((result) => {
          if (!renderResult || spec.render === undefined) return Effect.void;
          const completion = spec.completion;
          return CliInvocation.pipe(
            Effect.flatMap((invocation) =>
              renderPluginHumanResult({
                spec,
                commandInput: input,
                value: result,
                exitCode: resolveCommandCompletion(
                  spec.id,
                  result,
                  completion === undefined ? undefined : (value) => completion(value, input),
                ).exitCode,
                hostEnv: invocation.env,
                redactionTokens: [...sensitiveInputTokens, ...(spec.redactionTokens?.(result) ?? [])],
              }),
            ),
          );
        }),
      ),
    ),
  );
};

const renderPluginOwnedPreCommandFailure = async (params: {
  readonly commandId: string;
  readonly error: unknown;
  readonly selections: CliOutputSelection;
  readonly io?: RendererIO;
  readonly payloadStdout?: boolean;
  readonly context?: CliInvocationContext;
  readonly usage?: boolean;
  readonly extraRedactionTokens?: ReadonlyArray<string>;
}): Promise<void> => {
  await runCompiledCommand(Effect.fail(params.error), Layer.empty, () => undefined, {
    commandId: params.commandId,
    selections: params.selections,
    ...(params.context === undefined ? {} : { context: params.context }),
    ...(params.extraRedactionTokens === undefined || params.extraRedactionTokens.length === 0
      ? {}
      : { extraRedactionTokens: params.extraRedactionTokens }),
    preCommand: true,
    payloadStdout: params.payloadStdout === true,
    ...(params.usage ? { usage: true } : {}),
    ...(params.io === undefined ? {} : { io: params.io }),
  });
};

const runPluginOwnedCommand = (
  spec: ResolvedPluginCommandSpec,
  tokens: CommandTokens,
  options: RunPluginOwnedCommandOptions = {},
): Promise<void> => {
  const selections = options.selections ?? DEFAULT_CLI_OUTPUT_SELECTION;
  return runWithProcessAbortSignal(
    async (signal) => {
      await import("../runtime/bundled-plugins");
      const parsed = pluginOwnedCommandInputFromArgv(spec, tokens, selections.resultFormat);
      const sensitiveTokens = collectPluginOwnedSensitiveTokens(spec, parsed);
      const request = commandStdioRequest(spec, parsed.args);
      const completion = spec.completion;
      const stdinSource =
        options.stdin ??
        (options.context === undefined ? process.stdin : { isTTY: options.context.io.stdinIsTTY });
      const stdio = {
        ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
        ...(options.context?.io.stdin === undefined ? {} : { stdinStream: options.context.io.stdin }),
        stdoutIsTTY:
          options.io?.stdoutIsTTY === true || (options.io === undefined && process.stdout.isTTY === true),
        stdinIsTTY: stdinSource.isTTY === true,
        resultFormat: selections.resultFormat,
        rendererMode: selections.rendererMode,
      };
      if (signal.aborted) return;
      // Derive refusals from argv alone, without invoking plugin parsers before the lifecycle.
      const refusal = commandStdioRequestError({
        command: spec.id,
        request,
        ...stdio,
      });
      if (refusal !== undefined) {
        await renderPluginOwnedPreCommandFailure({
          commandId: spec.id,
          error: refusal,
          selections,
          ...(options.io === undefined ? {} : { io: options.io }),
          payloadStdout: request.stdout === true,
          ...(options.context === undefined ? {} : { context: options.context }),
          extraRedactionTokens: sensitiveTokens,
        });
        return;
      }
      let normalizedInput: ExecutableCommandInput;
      const operation = Effect.gen(function* () {
        normalizedInput = yield* validateEventCommandInput(spec, parsed);
        if (options.deprecation !== undefined) {
          const service = yield* Effect.serviceOption(DeprecationService);
          if (service._tag === "Some")
            yield* service.value.use({
              kind: "command",
              id: options.deprecation.id,
              notice: options.deprecation.notice,
              timestamp: DateTime.nowUnsafe(),
            });
        }
        return yield* withGrantedStdio(spec, normalizedInput, {
          ...stdio,
          ...(options.pluginName === undefined ? {} : { pluginName: options.pluginName }),
        });
      });
      const cwd = options.context?.cwd ?? (await Effect.runPromise(discoveryCwd()));
      const snapshot = createInvocationSnapshot(
        spec.id,
        { argv: tokens.argv, args: parsed.args, flags: parsed.flags },
        options.context,
        {
          flagDefinitions: pluginFlagDefinitions(spec),
          ...(spec.args === undefined ? {} : { argDefinitions: spec.args }),
        },
      );
      await runCompiledCommand(
        operation,
        defaultPluginRuntime(spec.bootstrap, cwd, selections, options.context),
        () => undefined,
        {
          ...compiledPluginOptions(spec, options),
          commandId: spec.id,
          selections,
          invocation: snapshot,
          payloadStdout: request.stdout === true,
          signal,
          ...(completion === undefined
            ? {}
            : { completion: (value: unknown) => completion(value, normalizedInput) }),
          renderEffect: (completed) =>
            spec.render === undefined
              ? Effect.void
              : CliInvocation.pipe(
                  Effect.flatMap((invocation) =>
                    renderPluginHumanResult({
                      spec,
                      commandInput: normalizedInput,
                      value: completed.value,
                      exitCode: completed.exitCode,
                      hostEnv: invocation.env,
                      redactionTokens: spec.redactionTokens?.(completed.value) ?? [],
                    }),
                  ),
                ),
        },
      );
    },
    options.signal === undefined ? {} : { signal: options.signal },
  );
};

const dispatchPluginOwnedCommand = async (
  row: PluginCommandRow,
  token: string,
  tokens: CommandTokens,
  selections: CliOutputSelection,
  signal?: AbortSignal,
  catalog: PluginCommandCatalog = createPluginCommandCatalog({ signal }),
): Promise<"dispatched" | "not-found"> => {
  if (signal?.aborted) return "dispatched";
  const spec = row.spec;
  if (spec === undefined) return "not-found";
  // A plugin-owned command honors the universal set plus `ndjson` when it
  // streams live. Refuse before --json key listing can report success.
  const payloadStdout = commandRequestsPayloadStdout(spec, tokens, pluginFlagDefinitions(spec));
  if (
    await rejectUnsupportedResultFormat(spec.id, spec, selections, {
      payloadStdout,
      ...(catalog.context === undefined ? {} : { context: catalog.context }),
    })
  )
    return "dispatched";
  const flagError = pluginOwnedCliFlagError(spec, tokens);
  if (flagError !== undefined) {
    const parsed = pluginOwnedCommandInputFromArgv(spec, tokens, selections.resultFormat);
    await renderPluginOwnedPreCommandFailure({
      commandId: spec.id,
      error: flagError,
      selections,
      ...(catalog.context?.io === undefined ? {} : { io: catalog.context.io }),
      payloadStdout,
      ...(catalog.context === undefined ? {} : { context: catalog.context }),
      extraRedactionTokens: collectPluginOwnedSensitiveTokens(spec, parsed),
      usage: true,
    });
    return "dispatched";
  }
  if (await emitJsonListModeIfRequested(selections, spec.resultSchema, catalog.context)) return "dispatched";
  await catalog.recordInputs(spec);
  const notice = commandDescriptorNotice(row.descriptor, token);
  await runPluginOwnedCommand(spec, tokens, {
    pluginName: row.pluginName,
    selections,
    ...(catalog.context === undefined ? {} : { context: catalog.context, io: catalog.context.io }),
    ...(signal === undefined ? {} : { signal }),
    ...(notice === undefined ? {} : { deprecation: { id: token, notice } }),
  });
  return "dispatched";
};

/** Discovery unavailable or a failed load: report it, unless local guidance applies. */
export const dispatchPluginUnavailable = async (input: {
  readonly token: string;
  readonly row: PluginCommandRow | { readonly unavailable: PluginCommandDiagnostic };
  readonly tokens: CommandTokens;
  readonly catalog: PluginCommandCatalog;
  readonly selections: CliOutputSelection;
  readonly payloadStdout?: boolean;
}): Promise<"unknown" | "dispatched"> => {
  const { token, row, tokens, catalog, selections, payloadStdout } = input;
  // Failed discovery cannot claim a known collision or a typo of a local command.
  if ("unavailable" in row && (await catalog.hasLocalGuidance([token, ...tokens.argv]))) return "unknown";
  await renderPluginOwnedPreCommandFailure({
    commandId: "unavailable" in row ? token : row.id,
    error: "unavailable" in row ? row.unavailable : row.loadError,
    selections,
    ...(catalog.context?.io === undefined ? {} : { io: catalog.context.io }),
    ...(payloadStdout === undefined ? {} : { payloadStdout }),
    ...(catalog.context === undefined ? {} : { context: catalog.context }),
  });
  return "dispatched";
};

const splitCommandTokensForStandalone = (
  spec: Pick<ExecutableCommandSpec, "id" | "flags" | "args" | "strict">,
  argv: ReadonlyArray<string>,
): CommandTokens =>
  splitCommandTokens(argv, specOwnerPolicy(spec, pluginFlagDefinitions(spec)), "none").command;

export const tryPluginOwnedCommand = async (
  token: string,
  row: PluginCommandRow,
  tokens: CommandTokens,
  signal?: AbortSignal,
  catalog: PluginCommandCatalog = createPluginCommandCatalog({ signal }),
  selections: CliOutputSelection = DEFAULT_CLI_OUTPUT_SELECTION,
): Promise<boolean> =>
  (await dispatchPluginOwnedCommand(row, token, tokens, selections, signal, catalog)) === "dispatched";
