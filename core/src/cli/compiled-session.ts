import * as RendererOutput from "@lando/renderer/output";
import { writeDiagnosticLine, writeResultLine } from "@lando/renderer/output";
import { listSelectableResultKeys } from "@lando/sdk/command-result";
import { Effect } from "effect";
import type { CliInvocationContext } from "../runtime/invocation-context";
import { type BugReportContext, type RendererMode, formatBugReport } from "./bug-report";
import { type CliInvocationSnapshot, newInvocationId } from "./command-lifecycle";
import type { JsonControl, ResultFormat } from "./format-flags";
import { currentInvocationSession } from "./invocation-session-state";
import { landoRenderer } from "./renderer/bundled-renderers";
import { activeRendererMode } from "./renderer-mode-state";

export { activeRendererMode, setActiveRendererMode } from "./renderer-mode-state";
export type { JsonControl };

export interface CompiledCommandInput {
  readonly argv: ReadonlyArray<string>;
  readonly parsedArgv?: ReadonlyArray<string>;
  /** How many positionals precede the `--` the user typed before a command tail; absent when none was typed. */
  readonly separatorAt?: number;
  readonly flags: Record<string, unknown>;
  readonly args: Record<string, unknown>;
  readonly rendererMode?: RendererMode;
  readonly resultFormat?: ResultFormat;
  readonly signal?: AbortSignal;
  readonly hostIo?: "cli";
  readonly context?: CliInvocationContext;
}

const assertNever = (value: never): never => value;

export const activeResultFormat = (): ResultFormat => currentInvocationSession().resultFormat;
export const activeJsonControl = (): JsonControl => currentInvocationSession().jsonControl;
export const activeJq = (): string | undefined => currentInvocationSession().jq;
export const activeDeprecationWarnings = (): boolean => currentInvocationSession().deprecationWarnings;
export const activeCommandId = (): string => currentInvocationSession().commandId;

export const getActiveCommandInvocation = (): CliInvocationSnapshot | undefined =>
  currentInvocationSession().invocation;

export const clearActiveCommandInvocation = (): void => {
  currentInvocationSession().invocation = undefined;
};

export const setActiveResultFormat = (format: ResultFormat): void => {
  currentInvocationSession().resultFormat = format;
};

export const setActiveJsonControl = (control: JsonControl): void => {
  currentInvocationSession().jsonControl = control;
};

export const setActiveJq = (jq: string | undefined): void => {
  currentInvocationSession().jq = jq;
};

export const activeProjectResultKeys = (): readonly string[] | undefined => {
  const control = activeJsonControl();
  switch (control.mode) {
    case "keys":
      return control.keys;
    case "off":
    case "list":
      return undefined;
    default:
      return assertNever(control);
  }
};

export const emitJsonListModeIfRequested = async (
  resultSchema: unknown,
  context?: CliInvocationContext,
): Promise<boolean> => {
  const control = activeJsonControl();
  switch (control.mode) {
    case "list":
      await emitResultLine(JSON.stringify(listSelectableResultKeys(resultSchema)), context);
      return true;
    case "off":
    case "keys":
      return false;
    default:
      return assertNever(control);
  }
};

export const setActiveDeprecationWarnings = (enabled: boolean): void => {
  currentInvocationSession().deprecationWarnings = enabled;
};

export const setActiveCommandId = (commandId: string): void => {
  currentInvocationSession().commandId = commandId;
};

export const setActiveCommandInvocation = (
  commandId: string,
  input: Pick<CompiledCommandInput, "argv" | "args" | "flags" | "context">,
  options: { readonly parentInvocationId?: string } = {},
): void => {
  const session = currentInvocationSession();
  const activeCommandInvocation = session.invocation;
  const sameCommand = activeCommandInvocation?.commandId === commandId;
  const invocationId =
    sameCommand && activeCommandInvocation?.invocationId !== undefined
      ? activeCommandInvocation.invocationId
      : newInvocationId();
  const parentInvocationId =
    options.parentInvocationId ?? (sameCommand ? activeCommandInvocation?.parentInvocationId : undefined);
  session.invocation = {
    commandId,
    argv: input.argv,
    args: input.args,
    flags: input.flags,
    cwd: input.context?.cwd ?? process.cwd(),
    invocationId,
    ...(parentInvocationId === undefined ? {} : { parentInvocationId }),
  };
};

export const resetActiveCommandInvocation = (
  commandId: string,
  argv: ReadonlyArray<string>,
  options: { readonly parentInvocationId?: string; readonly context?: CliInvocationContext } = {},
): void => {
  currentInvocationSession().invocation = {
    commandId,
    argv,
    args: {},
    flags: {},
    cwd: options.context?.cwd ?? process.cwd(),
    invocationId: newInvocationId(),
    ...(options.parentInvocationId === undefined ? {} : { parentInvocationId: options.parentInvocationId }),
  };
};

export const beginNestedCommandInvocation = (
  commandId: string,
  argv: ReadonlyArray<string>,
): CliInvocationSnapshot => {
  const parentInvocationId = getActiveCommandInvocation()?.invocationId;
  resetActiveCommandInvocation(commandId, argv, {
    ...(parentInvocationId === undefined ? {} : { parentInvocationId }),
  });
  return getActiveCommandInvocation() as CliInvocationSnapshot;
};

export const commandErrorMessage = (
  failure: import("@lando/sdk/command-result").ProjectedFailure,
  commandId: string = activeCommandId(),
  redactor?: import("@lando/sdk/secrets").Redactor,
  invocation?: Pick<CliInvocationContext, "env" | "coldConfig">,
  usage = false,
): string => {
  const context: BugReportContext = { commandId, coldConfig: invocation?.coldConfig };
  return formatBugReport({
    ...failure,
    context,
    rendererMode: activeRendererMode(),
    ...(redactor === undefined ? {} : { redactor }),
    ...(invocation === undefined ? {} : { sourceEnv: invocation.env }),
    ...(usage ? { usage } : {}),
  });
};

export const emitResultLine = (text: string, context?: CliInvocationContext): Promise<void> =>
  Effect.runPromise(
    writeResultLine(text).pipe(
      Effect.provide(RendererOutput.layerServiceForMode(activeRendererMode(), landoRenderer, context?.io)),
    ),
  );

export const emitDiagnosticLine = (text: string, context?: CliInvocationContext): Promise<void> =>
  Effect.runPromise(
    writeDiagnosticLine(text).pipe(
      Effect.provide(RendererOutput.layerServiceForMode(activeRendererMode(), landoRenderer, context?.io)),
    ),
  );
