import { commandDescriptorAliases } from "@lando/engine/commands/plugin-command-claims";
import { activeColorMode, withCliOutputSelections } from "@lando/engine/runtime/cli-options";
import { Cause, Effect, Layer } from "effect";
import type { CliInvocationContext } from "../runtime/invocation-context";
import { resolveBuiltInCommand } from "./built-in-command-registry";
import { resolveColorMode } from "./color-selection";
import { commandRequestsPayloadStdout, flagDefinitionsForCommand } from "./command-input";
import { runCompiledCommand } from "./compiled-runtime";
import { BUNDLED_COMMAND_DESCRIPTORS } from "./generated/bundled-command-descriptors";
import {
  type InvocationHead,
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

const staticCommandMetadata = (id: string) => {
  const builtIn = resolveBuiltInCommand(id)?.meta;
  if (builtIn !== undefined) return { spec: builtIn, flags: flagDefinitionsForCommand(builtIn) };
  const bundled =
    BUNDLED_COMMAND_DESCRIPTORS.find((row) => row.id === id) ??
    BUNDLED_COMMAND_DESCRIPTORS.find((row) => commandDescriptorAliases(row).includes(id));
  return bundled === undefined ? undefined : { spec: bundled, flags: bundled.flags };
};

/** Bound diagnostic reads for a known command tail before routing has an owner. */
export const staticCommandTailSplit = (
  argv: ReadonlyArray<string>,
  head: InvocationHead = resolveInvocationHead(argv),
) => {
  if (head.commandId === undefined) return undefined;
  const metadata = staticCommandMetadata(head.commandId);
  if (metadata === undefined || specTailFor(metadata.spec) !== "command") return undefined;
  return splitInvocation(argv, head, specOwnerPolicy(metadata.spec, metadata.flags));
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

/** Static identity is a hint for failure routing, not another pass of command resolution. */
export const failurePayloadStdoutForArgv = (argv: ReadonlyArray<string>, head: InvocationHead): boolean => {
  if (head.commandId === undefined) return false;
  const metadata = staticCommandMetadata(head.commandId);
  if (metadata === undefined) return possiblePayloadStdout(argv, head);
  const { spec, flags } = metadata;
  return commandRequestsPayloadStdout(
    spec,
    splitCommandTokens(argv.slice(head.commandEndIndex + 1), specOwnerPolicy(spec, flags)).command,
    flags,
  );
};

/** Before routing, static declarations for the command word are the best evidence. */
export const inferFailurePayloadStdout = (
  argv: ReadonlyArray<string>,
  head: InvocationHead = resolveInvocationHead(argv),
): boolean => failurePayloadStdoutForArgv(argv, head);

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
  const landoArgv = failureOutput?.globals ?? staticCommandTailGlobals(argv);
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
        payloadStdout:
          output.rendererMode === "json" && (failureOutput?.payloadStdout ?? inferFailurePayloadStdout(argv)),
      }),
    { logLevel, rendererMode: output.rendererMode, ...(colorMode === undefined ? {} : { colorMode }) },
  );
};
