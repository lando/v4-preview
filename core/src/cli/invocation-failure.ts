import { Cause, Effect, Layer } from "effect";
import type { CliInvocationContext } from "../runtime/invocation-context";
import { resolveColorMode } from "./color-selection";
import { runCompiledCommand } from "./compiled-runtime";
import { applyFailureOutputMode } from "./failure-output";
import { type InvocationHead, resolveInvocationHead } from "./invocation";
import { currentInvocationSession } from "./invocation-session-state";
import { resolveLogLevel } from "./log-level-selection";
import { activeColorMode, setActiveColorMode, setActiveLogLevel } from "./renderer-mode-state";

/** Before routing, static declarations for the command word are the best evidence. */
export const inferFailurePayloadStdout = async (
  argv: ReadonlyArray<string>,
  head: InvocationHead = resolveInvocationHead(argv),
): Promise<boolean> => (await import("./failure-payload-stdout")).failurePayloadStdout(argv, head);

export const renderInvocationFailure = async (input: {
  readonly error: unknown;
  readonly context: CliInvocationContext;
  readonly argv: ReadonlyArray<string>;
  readonly signal: AbortSignal | undefined;
}): Promise<void> => {
  const { error, context, argv, signal } = input;
  const selections = currentInvocationSession().failureOutput;
  const cause = Cause.isCause(error) ? error : Cause.die(error);
  if (signal?.aborted && Cause.hasInterruptsOnly(cause)) return;
  // When routing fails, static metadata can still bound a known command tail.
  const landoArgv =
    selections?.globals ?? (await import("./failure-payload-stdout")).staticCommandTailGlobals(argv);
  const logLevel = Effect.runSync(
    Effect.result(
      Effect.try({
        try: () => resolveLogLevel({ argv: landoArgv, env: context.env }),
        catch: (selectionError) => selectionError,
      }),
    ),
  );
  if (logLevel._tag === "Success" && logLevel.success.source !== "default") {
    setActiveLogLevel(logLevel.success.level);
  }
  if (activeColorMode() === undefined) {
    const color = Effect.runSync(
      Effect.result(
        Effect.try({
          try: () => resolveColorMode({ argv: landoArgv, env: context.env }),
          catch: (selectionError) => selectionError,
        }),
      ),
    );
    if (color._tag === "Success") setActiveColorMode(color.success.mode);
  }
  const output = applyFailureOutputMode(landoArgv, context.env);
  await runCompiledCommand(Effect.failCause(cause), Layer.empty, () => undefined, {
    context,
    preCommand: true,
    payloadStdout:
      output.rendererMode === "json" &&
      (selections?.payloadStdout ?? (await inferFailurePayloadStdout(argv))),
  });
};
