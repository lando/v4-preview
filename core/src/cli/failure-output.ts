import { commandDescriptorAliases } from "@lando/engine/commands/plugin-command-claims";
import {
  activeColorMode,
  disablePluginsFromSources,
  withCliOutputSelections,
} from "@lando/engine/runtime/cli-options";
import { makeAppDiscoveryResolver } from "@lando/landofile/traversal-policy";
import { Cause, Effect, Layer } from "effect";
import type { CliInvocationContext } from "../runtime/invocation-context";
import { resolveBuiltInCommand } from "./built-in-command-registry";
import { resolveColorMode } from "./color-selection";
import { commandRequestsPayloadStdout, flagDefinitionsForCommand } from "./command-input";
import { runCompiledCommand } from "./compiled-runtime";
import { BUNDLED_COMMAND_DESCRIPTORS } from "./generated/bundled-command-descriptors";
import {
  type InvocationHead,
  type SpecPolicyShape,
  possiblePayloadStdout,
  resolveInvocationHead,
  specOwnerPolicy,
  specTailFor,
  splitCommandTokens,
  splitInvocation,
} from "./invocation-parse";
import {
  type CliOutputSelection,
  DEFAULT_CLI_OUTPUT_SELECTION,
  type FailureMode,
  preCommandOutputMode,
  resolveLogLevel,
} from "./invocation-selections";
import { pluginFlagDefinitions } from "./plugin-flag-definitions";

export { type FailureMode, preCommandOutputMode } from "./invocation-selections";

export interface InvocationFailureOutput {
  readonly commandId?: string;
  readonly globals: ReadonlyArray<string>;
  /** After-name refusal selections choose the output mode but cannot tune diagnostics. */
  readonly outputArgv?: ReadonlyArray<string>;
  readonly configRenderer: string | undefined;
  /** Undefined means infer on failure; false proves no stdout payload is requested. */
  readonly payloadStdout?: boolean;
}

const builtInCommandMetadata = (id: string) => {
  const builtIn = resolveBuiltInCommand(id)?.meta;
  return builtIn === undefined ? undefined : { spec: builtIn, flags: flagDefinitionsForCommand(builtIn) };
};

/** Synchronous and disk-free, for checks every invocation makes; failures read the selected plugins too. */
const staticCommandMetadata = (id: string) => {
  const builtIn = builtInCommandMetadata(id);
  if (builtIn !== undefined) return builtIn;
  const bundled =
    BUNDLED_COMMAND_DESCRIPTORS.find((row) => row.id === id) ??
    BUNDLED_COMMAND_DESCRIPTORS.find((row) => commandDescriptorAliases(row).includes(id));
  return bundled === undefined ? undefined : { spec: bundled, flags: pluginFlagDefinitions(bundled) };
};

const commandTailSplit = (
  argv: ReadonlyArray<string>,
  head: InvocationHead,
  { spec, flags }: { readonly spec: SpecPolicyShape; readonly flags: Readonly<Record<string, unknown>> },
) =>
  specTailFor(spec) === "command" ? splitInvocation(argv, head, specOwnerPolicy(spec, flags)) : undefined;

/** Bound diagnostic reads for a known command tail before routing has an owner. */
export const staticCommandTailSplit = (
  argv: ReadonlyArray<string>,
  head: InvocationHead = resolveInvocationHead(argv),
) => {
  if (head.commandId === undefined) return undefined;
  const metadata = staticCommandMetadata(head.commandId);
  return metadata === undefined ? undefined : commandTailSplit(argv, head, metadata);
};

/** Separate dispatcher flags from a known command's declared flags and payload before routing. */
export const staticDispatcherSplit = (argv: ReadonlyArray<string>, head: InvocationHead) => {
  if (head.commandId === undefined) return undefined;
  const metadata = staticCommandMetadata(head.commandId);
  if (metadata === undefined || specTailFor(metadata.spec) === "all") return undefined;
  return splitInvocation(argv, head, specOwnerPolicy(metadata.spec, metadata.flags));
};

export const staticCommandTailGlobals = (argv: ReadonlyArray<string>, head?: InvocationHead) =>
  staticCommandTailSplit(argv, head)?.globals ?? argv;

type FailureContext = Pick<CliInvocationContext, "env" | "coldConfig" | "cwd">;

/** The plugin command dispatch would pick for a canonical id or alias, from manifests alone. */
const selectedPluginCommandMetadata = async (token: string, { env, coldConfig, cwd }: FailureContext) => {
  const paths = { env, coldConfig };
  // Unresolvable roots or an unreadable parent leave no app, and so no app-local plugins.
  const app = await makeAppDiscoveryResolver(undefined, undefined, paths)
    .resolve(cwd)
    .catch(() => undefined);
  const { readColdPluginCommands } = await import("./plugin-command-inputs");
  const commands = await readColdPluginCommands({
    env,
    paths,
    disable: disablePluginsFromSources(paths),
    ...(app?.kind === "found" ? { appRoot: app.directory } : {}),
  });
  const command =
    commands.find(({ id }) => id === token) ??
    commands.find(({ descriptor }) => commandDescriptorAliases(descriptor).includes(token));
  const inputs = await command?.inputs();
  return command === undefined || inputs === undefined
    ? undefined
    : { spec: { ...inputs, id: command.id }, flags: pluginFlagDefinitions(inputs) };
};

/**
 * What a failing command declared: a built-in, else the plugin command selection picks. Undefined when
 * nothing owns the token or a plugin's current files were never loaded. Reporting a failure must not
 * load plugin code to find out.
 */
const failingCommandMetadata = async (token: string, context: FailureContext) => {
  const builtIn = builtInCommandMetadata(token);
  return builtIn ?? (await selectedPluginCommandMetadata(token, context));
};

/** The Lando flags of a failing invocation, without the ones its command declares or forwards. */
export const failingCommandGlobals = async (
  argv: ReadonlyArray<string>,
  head: InvocationHead,
  context: FailureContext,
): Promise<ReadonlyArray<string>> => {
  if (head.commandId === undefined) return argv;
  const metadata = await failingCommandMetadata(head.commandId, context);
  return metadata === undefined ? argv : (commandTailSplit(argv, head, metadata)?.globals ?? argv);
};

/** Before routing, the declarations for the command word are the best evidence; unknown ones leave a guess. */
export const inferFailurePayloadStdout = async (
  argv: ReadonlyArray<string>,
  head: InvocationHead,
  context: FailureContext,
): Promise<boolean> => {
  if (head.commandId === undefined) return false;
  const metadata = await failingCommandMetadata(head.commandId, context);
  if (metadata === undefined) return possiblePayloadStdout(argv, head);
  const { spec, flags } = metadata;
  return commandRequestsPayloadStdout(
    spec,
    splitCommandTokens(argv.slice(head.commandEndIndex + 1), specOwnerPolicy(spec, flags)).command,
    flags,
  );
};

/** Derive the failure output mode from explicit recorded intent (or raw argv before a split). */
export const resolveFailureOutputMode = (
  argv: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
  intent?: InvocationFailureOutput,
): FailureMode =>
  preCommandOutputMode({
    argv: intent?.outputArgv ?? intent?.globals ?? argv,
    env,
    configRenderer: intent?.configRenderer,
  });

export const renderInvocationFailure = async (input: {
  readonly error: unknown;
  readonly context: CliInvocationContext;
  readonly argv: ReadonlyArray<string>;
  readonly signal: AbortSignal | undefined;
  readonly failureOutput?: InvocationFailureOutput | undefined;
  readonly selections?: CliOutputSelection | undefined;
}): Promise<void> => {
  const { error, context, argv, signal, failureOutput } = input;
  const cause = Cause.isCause(error) ? error : Cause.die(error);
  if (signal?.aborted && Cause.hasInterruptsOnly(cause)) return;
  const head = resolveInvocationHead(argv);
  const landoArgv = failureOutput?.globals ?? (await failingCommandGlobals(argv, head, context));
  const baseSelections = input.selections ?? DEFAULT_CLI_OUTPUT_SELECTION;
  const logLevelResult = Effect.runSync(
    Effect.result(
      Effect.try({
        try: () => resolveLogLevel({ argv: landoArgv, env: context.env }),
        catch: (selectionError) => selectionError,
      }),
    ),
  );
  const logLevel =
    logLevelResult._tag === "Success" && logLevelResult.success.source !== "default"
      ? logLevelResult.success.level
      : baseSelections.logLevel;
  let colorMode = activeColorMode() ?? input.selections?.colorMode;
  if (colorMode === undefined) {
    const colorResult = Effect.runSync(
      Effect.result(
        Effect.try({
          try: () => resolveColorMode({ argv: landoArgv, env: context.env }),
          catch: (selectionError) => selectionError,
        }),
      ),
    );
    if (colorResult._tag === "Success") colorMode = colorResult.success.mode;
  }
  const output = resolveFailureOutputMode(landoArgv, context.env, failureOutput);
  const payloadStdout =
    output.rendererMode === "json" &&
    (failureOutput?.payloadStdout ?? (await inferFailurePayloadStdout(argv, head, context)));
  const selections: CliOutputSelection = {
    ...baseSelections,
    rendererMode: output.rendererMode,
    resultFormat: output.resultFormat,
    logLevel,
    ...(colorMode === undefined ? {} : { colorMode }),
  };
  await withCliOutputSelections(
    () =>
      runCompiledCommand(Effect.failCause(cause), Layer.empty, () => undefined, {
        commandId: failureOutput?.commandId ?? "cli:unknown",
        selections,
        context,
        preCommand: true,
        payloadStdout,
      }),
    { logLevel, rendererMode: output.rendererMode, ...(colorMode === undefined ? {} : { colorMode }) },
  );
};
