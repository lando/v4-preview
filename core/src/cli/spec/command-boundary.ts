import type { RendererIO } from "@lando/renderer/io";
import { Effect, Layer, Schema } from "effect";
import type { CliInvocationContext } from "../../runtime/invocation-context";
import { type RendererMode, formatBugReport } from "../bug-report";
import type { ResultFormat } from "../format-flags";
import { runWithRendererHandling } from "../renderer-boundary";

const EmptyPreCommandResultSchema = Schema.Struct({});

export { specFlagsOf as extractSpecFlags } from "./input-coercion";

export const extractSpecParsedArgv = (input: unknown): ReadonlyArray<string> => {
  if (typeof input !== "object" || input === null) return [];
  if ("parsedArgv" in input && Array.isArray(input.parsedArgv)) {
    return input.parsedArgv.filter((arg): arg is string => typeof arg === "string");
  }
  return "argv" in input && Array.isArray(input.argv)
    ? input.argv.filter((arg): arg is string => typeof arg === "string")
    : [];
};

/**
 * User-facing failures that occur before a resolved command lifecycle
 * (pre-parse validation, runtime-layer construction) share this seam:
 * standard machine result envelope or text bug-report, non-zero exit, and
 * deliberately **no** `cli-<id>-init`/`-run`/`-error` lifecycle events.
 */
export interface PreCommandFailureInput {
  readonly commandId: string;
  readonly error: unknown;
  readonly rendererMode: RendererMode;
  readonly resultFormat: ResultFormat;
  readonly resultSchema?: Schema.Codec<unknown, unknown>;
  readonly failureExitCode?: number;
  readonly deprecationWarnings?: boolean;
  readonly io?: RendererIO;
  readonly context?: CliInvocationContext;
  /** A dash argument reserved stdout for the payload, so a machine failure goes to stderr. */
  readonly payloadStdout?: boolean;
  readonly setExitCode?: (code: number) => void;
  /** The CLI was called wrong (unknown command, bad flag): exits 2 and the human report omits log locations. */
  readonly usage?: boolean;
}

export const renderPreCommandFailure = async (input: PreCommandFailureInput): Promise<void> => {
  const exitCode = input.failureExitCode ?? (input.usage === true ? 2 : 1);
  await runWithRendererHandling(Effect.fail(input.error), {
    ...(input.context === undefined ? {} : { context: input.context }),
    runtime: Layer.empty,
    rendererMode: input.rendererMode,
    resultFormat: input.resultFormat,
    command: input.commandId,
    resultSchema: input.resultSchema ?? EmptyPreCommandResultSchema,
    ...(input.deprecationWarnings === undefined ? {} : { deprecationWarnings: input.deprecationWarnings }),
    ...(input.io === undefined ? {} : { io: input.io }),
    ...(input.payloadStdout === true ? { payloadStdout: true } : {}),
    ...(input.setExitCode === undefined ? {} : { setExitCode: input.setExitCode }),
    failureExitCode: () => exitCode,
    formatError: (failure, redactor) =>
      formatBugReport({
        ...failure,
        ...(input.context === undefined ? {} : { sourceEnv: input.context.env, io: input.context.io }),
        redactor,
        context: { commandId: input.commandId, coldConfig: input.context?.coldConfig },
        rendererMode: input.rendererMode,
        ...(input.usage === true ? { usage: true } : {}),
      }),
    formatErrorAlreadyRedacted: true,
  });
};
