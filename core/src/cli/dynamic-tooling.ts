import {
  type ConfirmDestructiveTooling,
  type RunToolingResult,
  runTooling,
  runToolingRedactionTokens,
} from "@lando/engine/operations/tooling";
import { runBunShellTooling } from "@lando/engine/operations/tooling-bun-script";
import { cliRuntimeOptions } from "@lando/engine/runtime/cli-options";
import { toolingInputError } from "@lando/landofile/tooling-input";
import { isStdioRendererIO } from "@lando/renderer/io";
import { commandCompletionFromExitCode } from "@lando/sdk/command-result";
import {
  type BunShellScriptEmptyError,
  type BunShellScriptFrontMatterError,
  type CacheError,
  type CommandAliasConflictError,
  type CommandAliasTargetError,
  type LandofileFormConflictError,
  type NotImplementedError,
  type ToolingCommandUnavailableError,
  ToolingCompileError,
  ToolingExecError,
  type ToolingInputError,
} from "@lando/sdk/errors";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import { type ToolingInputDeclaration, ToolingResult } from "@lando/sdk/schema";
import { InteractionService } from "@lando/sdk/services";
import { Effect, Layer, Option } from "effect";
import { isCi } from "../interaction/interactive-driver";
import type { CliInvocationContext } from "../runtime/invocation-context";
import { makeLandoRuntime } from "../runtime/layer";
import { selectionOwnershipHint } from "./cli-help";
import { createInvocationSnapshot } from "./command-input";
import { finishCommandProgress } from "./command-progress";
import { renderRunToolingResult } from "./commands/tooling";
import {
  emitJsonListModeIfRequested,
  runCompiledCommand,
  runWithProcessAbortSignal,
} from "./compiled-runtime";
import {
  attachToolingHostIo,
  resolveCliToolingHostIo,
  resolveCliToolingStdinMode,
  toolingHostStdin,
} from "./exec-host-io";
import { isMachineResultFormat } from "./format-flags";
import {
  type CliOutputSelection,
  DEFAULT_CLI_OUTPUT_SELECTION,
  rejectUnsupportedResultFormat,
} from "./invocation-selections";
import type { LandoFlagMatch } from "./lando-flags";
import { confirmThroughInteraction, requireConfirmation } from "./require-confirmation";
import { renderPreCommandFailure } from "./spec/command-boundary";
import { withToolingInputPrompts } from "./tooling-input-prompts";
import { type ToolingRoute, toolingRouteError } from "./tooling-router";
import { isUnattendedOutput } from "./unattended-run";

const dynamicToolingOptions = {
  resultSchema: ToolingResult,
  redactionTokens: runToolingRedactionTokens,
  completion: (result: RunToolingResult) => commandCompletionFromExitCode(result.exitCode),
  // A tool runs the user's own process, so the user's own Ctrl+C needs no report.
  quietInterruption: true,
  failureExitCode: (error: unknown) => {
    if (!(error instanceof ToolingExecError)) return undefined;
    return error.variable === undefined ? error.exitCode : 1;
  },
} as const;

/** Retire event rendering before a keyboard-attached PTY so the tree does not fight the session. */
const withKeyboardHandoff = <A, E, R>(
  handoff: boolean,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  handoff
    ? Effect.gen(function* () {
        yield* finishCommandProgress();
        return yield* effect;
      })
    : effect;

/** Live sinks only for human formats; envelope formats collect into the result document. */
const dynamicToolingStreaming = (selections: CliOutputSelection): { readonly streamingMode?: "live" } =>
  isMachineResultFormat(selections.resultFormat) ? {} : { streamingMode: "live" };

/** The answer typed as `--yes`/`-y`; the last one wins, as for a declared boolean flag. */
const readTypedConsent = (
  name: string,
  tokens: ReadonlyArray<string>,
): Effect.Effect<boolean, ToolingInputError> => {
  const values = tokens.map((token) => (token.includes("=") ? token.slice(token.indexOf("=") + 1) : "true"));
  return values.every((value) => value === "true" || value === "false")
    ? Effect.succeed(values.at(-1) === "true")
    : Effect.fail(toolingInputError({ name }, "Boolean flag yes needs true or false.", "yes"));
};

/**
 * Asks only where a person reads the output. The question goes to stderr, so a redirected stdout does
 * not prevent it; the interaction service still needs a terminal stdin and stderr.
 */
const consentFor =
  (
    name: string,
    tokens: ReadonlyArray<string>,
    { resultFormat }: CliOutputSelection,
    context: CliInvocationContext | undefined,
  ): ConfirmDestructiveTooling =>
  (request) =>
    Effect.gen(function* () {
      const yes = yield* readTypedConsent(name, tokens);
      const noInteractive =
        (yield* isUnattendedOutput(resultFormat)) ||
        (context !== undefined && !isStdioRendererIO(context.io));
      yield* requireConfirmation({ ...request, yes, noInteractive });
    });

const terminalCanPrompt = (context: CliInvocationContext | undefined): boolean =>
  process.stdin.isTTY === true &&
  process.stdout.isTTY === true &&
  process.stderr.isTTY === true &&
  !isCi(context?.env ?? process.env);

const assertNever = (value: never): never => value;

/** A person at a terminal may let a tool start its stopped service parked; nobody else is asked. */
const confirmParkedStart = (question: string) =>
  Effect.serviceOption(InteractionService).pipe(
    Effect.flatMap((interaction) =>
      Option.isNone(interaction)
        ? Effect.succeed(false)
        : confirmThroughInteraction(interaction.value, question).pipe(
            Effect.map((answer) => answer === "accepted"),
          ),
    ),
  );

const toolingFlagDefinitions = (declaration: ToolingInputDeclaration) =>
  Object.fromEntries(
    declaration.flags.map((flag) => [
      flag.name,
      {
        type: flag.boolean ? "boolean" : "option",
        ...(flag.choices === undefined ? {} : { options: flag.choices }),
        ...(flag.sensitive ? { sensitive: true } : {}),
      },
    ]),
  );

const toolingArgDefinitions = (declaration: ToolingInputDeclaration) =>
  Object.fromEntries(
    declaration.args.map((arg) => [arg.name, { ...(arg.sensitive ? { sensitive: true } : {}) }]),
  );

const toolingSnapshot = (
  name: string,
  context?: CliInvocationContext,
  declaration?: ToolingInputDeclaration,
) =>
  createInvocationSnapshot(`app:${name}`, { argv: [], args: {}, flags: {} }, context, {
    ...(declaration === undefined
      ? {}
      : {
          flagDefinitions: toolingFlagDefinitions(declaration),
          argDefinitions: toolingArgDefinitions(declaration),
        }),
  });

export const runDynamicTooling = async (
  argv: ReadonlyArray<string>,
  parentSignal?: AbortSignal,
  declaration?: ToolingInputDeclaration,
  context?: CliInvocationContext,
  selections: CliOutputSelection = DEFAULT_CLI_OUTPUT_SELECTION,
  consent: ReadonlyArray<string> = [],
): Promise<void> => {
  if (parentSignal?.aborted) return;
  const name = argv[0];
  if (name === undefined) throw new Error("Missing tooling command name");
  const taskArgv = argv.slice(1);
  // The first separator belongs to Lando; subsequent separators belong to the task.
  const commandArgv = taskArgv[0] === "--" ? taskArgv.slice(1) : taskArgv;
  if (await emitJsonListModeIfRequested(selections, ToolingResult, context)) return;
  const human = !isMachineResultFormat(selections.resultFormat) && selections.rendererMode !== "json";
  const { restore = () => {}, ...hostIo } = resolveCliToolingHostIo(context, human, attachToolingHostIo);
  const interactive = hostIo.tty === true;
  const commandId = `app:${name}`;
  const invocation = toolingSnapshot(name, context, declaration);
  return runWithProcessAbortSignal(
    (signal) =>
      runCompiledCommand(
        withKeyboardHandoff(
          interactive,
          withToolingInputPrompts(
            { human: human && terminalCanPrompt(context), context },
            (askMissingInput) =>
              runTooling({
                name,
                input: { _tag: "RawArgv", argv: commandArgv },
                ...(declaration === undefined ? {} : { expectedInputRevision: declaration.revision }),
                ...(askMissingInput === undefined ? {} : { askMissingInput }),
                confirm: consentFor(name, consent, selections, context),
                ...hostIo,
                signal,
                ...(human ? { confirmParkedStart } : {}),
              }),
          ),
        ),
        makeLandoRuntime(
          cliRuntimeOptions(
            {
              bootstrap: "app",
              logLevel: selections.logLevel,
              renderer: selections.rendererMode,
              plugins: { policy: "discovery" },
            },
            context?.env,
            context?.coldConfig,
          ),
        ),
        renderRunToolingResult,
        {
          ...dynamicToolingOptions,
          commandId,
          selections,
          invocation,
          ...(context === undefined ? {} : { context }),
          signal,
          ...dynamicToolingStreaming(selections),
        },
      ),
    parentSignal === undefined ? {} : { signal: parentSignal },
  ).finally(restore);
};

const runDynamicBunShellTooling = async (
  route: Extract<ToolingRoute, { readonly _tag: "bun-script" }>,
  argv: ReadonlyArray<string>,
  selections: CliOutputSelection,
  parentSignal?: AbortSignal,
  context?: CliInvocationContext,
  consent: ReadonlyArray<string> = [],
): Promise<void> => {
  if (parentSignal?.aborted) return;
  const { name, appRoot, relativePath } = route;
  let input: ToolingInputDeclaration | undefined;
  switch (route.availability._tag) {
    case "Ready":
      input = route.availability.input;
      break;
    case "Disabled":
    case "Unavailable":
      break;
    default:
      return route.availability satisfies never;
  }
  const commandArgv = argv[0] === "--" ? argv.slice(1) : argv;
  if (await emitJsonListModeIfRequested(selections, ToolingResult, context)) return;
  const human = !isMachineResultFormat(selections.resultFormat) && selections.rendererMode !== "json";
  const mode = resolveCliToolingStdinMode(context, human, toolingHostStdin);
  // A script that reads a route fact needs the applied plan and router, so only it boots the app
  // tier; every other script keeps the provider-free minimal path.
  const readsRouteFacts = route.availability._tag === "Ready" && route.availability.readsRouteFacts === true;
  const commandId = `app:${name}`;
  const invocation = toolingSnapshot(name, context, input);
  return runWithProcessAbortSignal(
    (signal) => {
      const effect = withKeyboardHandoff(
        mode === "keyboard",
        withToolingInputPrompts({ human: human && terminalCanPrompt(context), context }, (askMissingInput) =>
          runBunShellTooling(
            {
              name,
              input: { _tag: "RawArgv", argv: commandArgv },
              ...(input === undefined ? {} : { expectedInputRevision: input.revision }),
              ...(askMissingInput === undefined ? {} : { askMissingInput }),
              confirm: consentFor(name, consent, selections, context),
              ...(mode === "none"
                ? {}
                : { hostIo: mode === "keyboard" ? ("terminal" as const) : ("stdin" as const) }),
              signal,
              relativePath: relativePath ?? `${name.split(":").join("/")}.bun.sh`,
            },
            appRoot,
          ),
        ).pipe(
          Effect.flatMap((result) =>
            result === undefined
              ? Effect.fail(
                  new ToolingCompileError({
                    message: `Cached script-backed tooling command app:${escapeDiagnosticText(name)} is no longer available.`,
                    tool: name,
                    remediation: "Retry the command.",
                  }),
                )
              : Effect.succeed(result),
          ),
        ),
      );
      return runCompiledCommand(
        effect,
        readsRouteFacts
          ? makeLandoRuntime(
              cliRuntimeOptions(
                {
                  bootstrap: "app",
                  logLevel: selections.logLevel,
                  renderer: selections.rendererMode,
                  plugins: { policy: "discovery" },
                },
                context?.env,
                context?.coldConfig,
              ),
            )
          : makeLandoRuntime(
              cliRuntimeOptions(
                {
                  bootstrap: "minimal",
                  logLevel: selections.logLevel,
                  renderer: selections.rendererMode,
                  plugins: { policy: "discovery" },
                },
                context?.env,
                context?.coldConfig,
              ),
            ),
        renderRunToolingResult,
        {
          ...dynamicToolingOptions,
          commandId,
          selections,
          invocation,
          ...(context === undefined ? {} : { context }),
          signal,
          ...dynamicToolingStreaming(selections),
        },
      );
    },
    parentSignal === undefined ? {} : { signal: parentSignal },
  );
};

const runDynamicToolingFailure = (
  name: string,
  error:
    | ToolingCompileError
    | ToolingCommandUnavailableError
    | CacheError
    | LandofileFormConflictError
    | CommandAliasConflictError
    | CommandAliasTargetError
    | BunShellScriptEmptyError
    | BunShellScriptFrontMatterError
    | NotImplementedError,
  selections: CliOutputSelection,
  context?: CliInvocationContext,
): Promise<void> =>
  runCompiledCommand(Effect.fail(error), Layer.empty, () => undefined, {
    ...dynamicToolingOptions,
    commandId: `app:${name}`,
    selections,
    invocation: toolingSnapshot(name, context),
    ...(context === undefined ? {} : { context }),
  });

export const renderAliasResolutionFailure = async (
  error: unknown,
  context?: CliInvocationContext,
  commandId = "cli:alias-resolution",
  selections: CliOutputSelection = DEFAULT_CLI_OUTPUT_SELECTION,
): Promise<void> => {
  await renderPreCommandFailure({
    ...(context === undefined ? {} : { context }),
    commandId,
    error,
    rendererMode: selections.rendererMode,
    resultFormat: selections.resultFormat,
  });
};

export interface ToolingSelectionOwnership {
  readonly taskName: string;
  /** The `--format` occurrence typed after the task name, when there is one. */
  readonly format?: LandoFlagMatch;
}

export interface RouteResolvedToolingOptions {
  readonly signal?: AbortSignal;
  readonly context?: CliInvocationContext;
  readonly ownership?: ToolingSelectionOwnership;
  readonly selections?: CliOutputSelection;
  /** Lando's `--yes`/`-y` tokens for a destructive task, which it never receives as input. */
  readonly consent?: ReadonlyArray<string>;
}

export const routeResolvedTooling = async (
  route: ToolingRoute,
  argv: ReadonlyArray<string>,
  options: RouteResolvedToolingOptions = {},
): Promise<boolean> => {
  const { signal, context } = options;
  const selections = options.selections ?? DEFAULT_CLI_OUTPUT_SELECTION;
  const remediationSuffix =
    options.ownership?.format === undefined
      ? undefined
      : selectionOwnershipHint(options.ownership.format, options.ownership.taskName);
  if (signal?.aborted) return true;
  switch (route._tag) {
    case "not-tooling":
    case "built-in":
    case "plugin":
    case "alias-disabled":
    case "unknown-tooling":
      return false;
    case "cache-miss":
      if (route.reason === "rebuild-failed") {
        await renderPreCommandFailure({
          ...(context === undefined ? {} : { context }),
          commandId: route.commandId,
          error: route.error,
          rendererMode: selections.rendererMode,
          resultFormat: selections.resultFormat,
        });
      } else await runDynamicToolingFailure(route.name, toolingRouteError(route), selections, context);
      return true;
    case "bun-script":
      await import("../runtime/bundled-plugins");
      // A tooling task renders its own streams and declares no opt-in format.
      if (
        await rejectUnsupportedResultFormat(`app:${route.name}`, undefined, selections, {
          ...(context === undefined ? {} : { context }),
          ...(remediationSuffix === undefined ? {} : { remediationSuffix }),
        })
      )
        return true;
      await runDynamicBunShellTooling(route, argv, selections, signal, context, options.consent);
      return true;
    case "tooling":
      await import("../runtime/bundled-plugins");
      if (
        await rejectUnsupportedResultFormat(`app:${route.name}`, undefined, selections, {
          ...(context === undefined ? {} : { context }),
          ...(remediationSuffix === undefined ? {} : { remediationSuffix }),
        })
      )
        return true;
      switch (route.availability._tag) {
        case "Ready":
          await runDynamicTooling(
            [route.name, ...argv],
            signal,
            route.availability.input,
            context,
            selections,
            options.consent,
          );
          break;
        case "Disabled":
        case "Unavailable":
          await runDynamicTooling([route.name, ...argv], signal, undefined, context, selections);
          break;
        default:
          return route.availability satisfies never;
      }
      return true;
    default:
      return assertNever(route);
  }
};
