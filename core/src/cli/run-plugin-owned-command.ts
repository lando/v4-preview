import { cliRuntimeOptions } from "@lando/engine/runtime/cli-options";
import { discoveryCwd } from "@lando/landofile/operation-discovery";
import type { RendererIO } from "@lando/renderer/io";
import { resolveCommandCompletion } from "@lando/sdk/command-result";
import type {
  CommandInputValidationError,
  CommandStdioError,
  ConfigError,
  LandoRuntimeBootstrapError,
} from "@lando/sdk/errors";
import type { ExecutableCommandInput, ExecutableCommandSpec } from "@lando/sdk/plugins";
import type { DeprecationNotice } from "@lando/sdk/schema";
import { DeprecationService, Renderer } from "@lando/sdk/services";
import { DateTime, Effect, Layer } from "effect";
import { makeLandoRuntime } from "../runtime/layer";
import { commandDescriptorNotice } from "./command-catalog";
import {
  type CommandStdioStdin,
  commandStdioRequest,
  commandStdioRequestError,
  grantCommandStdio,
} from "./command-stdio";
import { commandRequestsPayloadStdout } from "./command-stdout-request";
import { type CommandTokens, splitCommandTokens } from "./command-tokens";
import {
  activeRendererMode,
  activeResultFormat,
  emitJsonListModeIfRequested,
  resetActiveCommandInvocation,
  runCompiledCommand,
  runWithProcessAbortSignal,
  setActiveCommandId,
} from "./compiled-runtime";
import { validateEventCommandInput } from "./event-command-input";
import { specOwnerPolicy } from "./flag-claims";
import {
  type PluginCommandCatalog,
  type PluginCommandRow,
  createPluginCommandCatalog,
} from "./plugin-command-catalog";
import type { PluginCommandDiagnostic } from "./plugin-command-diagnostic";
import { pluginFlagDefinitions } from "./plugin-flag-definitions";
import { pluginOwnedCliFlagError, pluginOwnedCommandInputFromArgv } from "./plugin-owned-command-input";

export { pluginFlagDefinitions } from "./plugin-flag-definitions";
export {
  pluginOwnedCliFlagError,
  pluginOwnedCommandInputFromArgv,
  renderPluginOwnedCommandHelp,
} from "./plugin-owned-command-input";

import type { MalformedCliFlagValueError, UnknownCliFlagError } from "@lando/sdk/errors";
import type { CliInvocationContext } from "../runtime/invocation-context";
import { CommandPayloadStdout } from "./command-payload-stdout";
import { withRedactedRenderer } from "./redacted-renderer";
import { rejectUnsupportedResultFormat } from "./result-format-guard";

const PLUGIN_OWNED_COMMAND_ID = /^[a-z][a-z0-9-]*(:[a-z][a-z0-9-]*)+$/u;

export const isPluginOwnedCommandId = (token: string): boolean => PLUGIN_OWNED_COMMAND_ID.test(token);

export interface RunPluginOwnedCommandOptions {
  readonly context?: CliInvocationContext;
  readonly io?: RendererIO;
  readonly stdin?: CommandStdioStdin;
  readonly signal?: AbortSignal;
  readonly deprecation?: { readonly id: string; readonly notice: DeprecationNotice };
}

export interface PluginOwnedCommandEffectOptions {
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
  context?: CliInvocationContext,
): PluginOwnedRuntime =>
  makeLandoRuntime(
    cliRuntimeOptions(
      { bootstrap, cwd, plugins: { policy: "discovery" } },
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

const withGrantedStdio = Effect.fnUntraced(function* <A, E, R>(
  spec: Pick<ExecutableCommandSpec<A, E, R>, "id" | "args" | "run">,
  input: ExecutableCommandInput,
  grantOptions: PluginOwnedCommandEffectOptions,
): Effect.fn.Return<A, E | CommandStdioError, R | Renderer> {
  const renderer = yield* Renderer;
  const payloadStdout = yield* Effect.serviceOption(CommandPayloadStdout);
  // Capture base stdout before the redacted wrapper so granted payload bytes stay exact.
  const baseStdout = payloadStdout._tag === "Some" ? payloadStdout.value : renderer.output.stdout;
  const request = commandStdioRequest(spec, input.args);
  const stdio = yield* grantCommandStdio({
    ...grantOptions,
    command: spec.id,
    request,
    baseStdout,
    stdoutIsTTY: grantOptions.stdoutIsTTY === true,
    stdinIsTTY: grantOptions.stdinIsTTY === true,
    resultFormat: grantOptions.resultFormat ?? "text",
    rendererMode: grantOptions.rendererMode ?? "lando",
  });
  const grantedInput: ExecutableCommandInput = stdio === undefined ? input : { ...input, stdio };
  return yield* withRedactedRenderer(spec.run(grantedInput));
});

export const pluginOwnedCommandEffect = <A, E, R>(
  spec: Pick<
    ExecutableCommandSpec<A, E, R>,
    "id" | "flags" | "args" | "strict" | "run" | "render" | "redactionTokens" | "completion"
  >,
  argv: ReadonlyArray<string>,
  renderResult: boolean,
  options: PluginOwnedCommandEffectOptions = {},
): Effect.Effect<
  A,
  E | CommandInputValidationError | MalformedCliFlagValueError | UnknownCliFlagError | CommandStdioError,
  R | Renderer
> => {
  const tokens = splitCommandTokensForStandalone(spec, argv);
  const flagError = pluginOwnedCliFlagError(spec, tokens);
  if (flagError !== undefined) return Effect.fail(flagError);
  const parsed = pluginOwnedCommandInputFromArgv(spec, tokens, options.resultFormat);
  return validateEventCommandInput(spec, parsed).pipe(
    Effect.flatMap((input) =>
      withGrantedStdio(spec, input, options).pipe(
        Effect.tap((result) => {
          if (!renderResult || spec.render === undefined) return Effect.void;
          const render = spec.render;
          const completion = spec.completion;
          return withRedactedRenderer(
            render({
              input,
              result,
              stdout: "",
              stderr: "",
              exitCode: resolveCommandCompletion(
                spec.id,
                result,
                completion === undefined ? undefined : (value) => completion(value, input),
              ).exitCode,
            }),
            { redactionTokens: spec.redactionTokens?.(result) ?? [] },
          );
        }),
      ),
    ),
  );
};

const renderPluginOwnedPreCommandFailure = async (
  error: unknown,
  io?: RendererIO,
  payloadStdout = false,
  context?: CliInvocationContext,
  usage = false,
): Promise<void> => {
  await runCompiledCommand(Effect.fail(error), Layer.empty, () => undefined, {
    ...(context === undefined ? {} : { context }),
    preCommand: true,
    payloadStdout,
    ...(usage ? { usage } : {}),
    ...(io === undefined ? {} : { io }),
  });
};

const runPluginOwnedCommand = (
  spec: ExecutableCommandSpec,
  tokens: CommandTokens,
  options: RunPluginOwnedCommandOptions = {},
): Promise<void> =>
  runWithProcessAbortSignal(
    async (signal) => {
      await import("../runtime/bundled-plugins");
      const parsed = pluginOwnedCommandInputFromArgv(spec, tokens, activeResultFormat());
      const request = commandStdioRequest(spec, parsed.args);
      const flagError = pluginOwnedCliFlagError(spec, tokens);
      if (flagError !== undefined) {
        await renderPluginOwnedPreCommandFailure(
          flagError,
          options.io,
          request.stdout === true,
          options.context,
          true,
        );
        return;
      }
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
        resultFormat: activeResultFormat(),
        rendererMode: activeRendererMode(),
      };
      if (signal.aborted) return;
      // Derive refusals from argv alone, without invoking plugin parsers before the lifecycle.
      const refusal = commandStdioRequestError({
        command: spec.id,
        request,
        ...stdio,
      });
      if (refusal !== undefined) {
        await renderPluginOwnedPreCommandFailure(
          refusal,
          options.io,
          request.stdout === true,
          options.context,
        );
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
        return yield* withGrantedStdio(spec, normalizedInput, stdio);
      });
      const cwd = options.context?.cwd ?? (await Effect.runPromise(discoveryCwd()));
      await runCompiledCommand(
        operation,
        defaultPluginRuntime(spec.bootstrap, cwd, options.context),
        () => undefined,
        {
          ...compiledPluginOptions(spec, options),
          payloadStdout: request.stdout === true,
          signal,
          ...(completion === undefined
            ? {}
            : { completion: (value: unknown) => completion(value, normalizedInput) }),
          renderEffect: (completed) =>
            spec.render === undefined
              ? Effect.void
              : withRedactedRenderer(
                  spec.render({
                    input: normalizedInput,
                    result: completed.value,
                    stdout: "",
                    stderr: "",
                    exitCode: completed.exitCode,
                  }),
                  { redactionTokens: spec.redactionTokens?.(completed.value) ?? [] },
                ),
        },
      );
    },
    options.signal === undefined ? {} : { signal: options.signal },
  );

const dispatchPluginOwnedCommand = async (
  row: PluginCommandRow,
  token: string,
  tokens: CommandTokens,
  signal?: AbortSignal,
  catalog: PluginCommandCatalog = createPluginCommandCatalog({ signal }),
): Promise<"dispatched" | "not-found"> => {
  if (signal?.aborted) return "dispatched";
  const spec = row.spec;
  if (spec === undefined) return "not-found";
  setActiveCommandId(spec.id);
  resetActiveCommandInvocation(spec.id, tokens.argv, {
    ...(catalog.context === undefined ? {} : { context: catalog.context }),
  });
  // A plugin-owned command honors the universal set plus `ndjson` when it
  // streams live. Refuse before --json key listing can report success.
  const payloadStdout = commandRequestsPayloadStdout(spec, tokens, pluginFlagDefinitions(spec));
  if (
    await rejectUnsupportedResultFormat(spec.id, spec, {
      payloadStdout,
      ...(catalog.context === undefined ? {} : { context: catalog.context }),
    })
  )
    return "dispatched";
  const flagError = pluginOwnedCliFlagError(spec, tokens);
  if (flagError !== undefined) {
    await renderPluginOwnedPreCommandFailure(
      flagError,
      catalog.context?.io,
      payloadStdout,
      catalog.context,
      true,
    );
    return "dispatched";
  }
  if (await emitJsonListModeIfRequested(spec.resultSchema, catalog.context)) return "dispatched";
  const notice = commandDescriptorNotice(row.descriptor, token);
  await runPluginOwnedCommand(spec, tokens, {
    ...(catalog.context === undefined ? {} : { context: catalog.context, io: catalog.context.io }),
    ...(signal === undefined ? {} : { signal }),
    ...(notice === undefined ? {} : { deprecation: { id: token, notice } }),
  });
  return "dispatched";
};

/** Discovery unavailable or a failed load: report it, unless a close spelling belongs to a command. */
export const dispatchPluginUnavailable = async (input: {
  readonly token: string;
  readonly row: PluginCommandRow | { readonly unavailable: PluginCommandDiagnostic };
  readonly tokens: CommandTokens;
  readonly catalog: PluginCommandCatalog;
  readonly payloadStdout?: boolean;
}): Promise<"unknown" | "dispatched"> => {
  const { token, row, tokens, catalog, payloadStdout } = input;
  // Failed discovery cannot claim a typo of a command that does not need plugins.
  if ("unavailable" in row && (await catalog.hasCloseSpelling([token, ...tokens.argv]))) return "unknown";
  setActiveCommandId("unavailable" in row ? token : row.id);
  await renderPluginOwnedPreCommandFailure(
    "unavailable" in row ? row.unavailable : row.loadError,
    catalog.context?.io,
    payloadStdout,
    catalog.context,
  );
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
): Promise<boolean> =>
  (await dispatchPluginOwnedCommand(row, token, tokens, signal, catalog)) === "dispatched";
