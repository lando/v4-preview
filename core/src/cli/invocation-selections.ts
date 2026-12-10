import {
  ColorSelectionError,
  JsonJqConflictError,
  JsonProjectionError,
  LogLevelSelectionError,
  NotImplementedError,
  RendererSelectionError,
} from "@lando/sdk/errors";
import type { CliInvocationContext } from "../runtime/invocation-context";
import { selectionOwnershipHint } from "./cli-help";
import { resolveColorMode } from "./color-selection";
import {
  activeJq,
  activeJsonControl,
  activeRendererMode,
  activeResultFormat,
  setActiveCommandId,
  setActiveDeprecationWarnings,
  setActiveJq,
  setActiveJsonControl,
  setActiveRendererMode,
  setActiveResultFormat,
} from "./compiled-runtime";
import type { readConfigCliGlobals } from "./config-cli-globals";
import { preCommandOutputMode, refusalOutputMode } from "./failure-output";
import {
  DEFAULT_RESULT_FORMAT,
  extractFormatFlags,
  isEnvelopeResultFormat,
  resolveJsonControl,
  selectResultFormat,
} from "./format-flags";
import { type LandoFlagMatch, failedLandoFlag, scanLandoFlags } from "./lando-flags";
import { resolveLogLevel } from "./log-level-selection";
import { resolveCliDeprecationWarnings, resolveCliRendererMode } from "./renderer-boundary";
import { applyDebugRendererFlip } from "./renderer-mode-resolution";
import { setActiveColorMode, setActiveLogLevel } from "./renderer-mode-state";
import { renderPreCommandFailure } from "./spec/command-boundary";
import { resolveTrace, setActiveTrace } from "./trace-selection";

/**
 * The selection chain: trace, log level, renderer, color, result format, and
 * JSON control, applied in typed order before any owner handler runs.
 */

const jsonControlConflict = (): JsonJqConflictError | JsonProjectionError | undefined => {
  const control = activeJsonControl();
  if (control.mode === "list" && activeJq() !== undefined) {
    return new JsonJqConflictError({
      message: "Cannot combine --jq with bare --json.",
      remediation: "cannot use --jq with bare --json; pass --json key1,key2 or omit --json",
    });
  }
  if (
    (control.mode === "keys" || activeJq() !== undefined) &&
    !isEnvelopeResultFormat(activeResultFormat())
  ) {
    return new JsonProjectionError({
      message: "JSON projection requires an envelope format.",
      keys: control.mode === "keys" ? [...control.keys] : [],
      available: [],
      reason: "format_conflict",
      remediation: "Use --format=json or --format=yaml, or omit --format when projecting or using --jq.",
    });
  }
  return undefined;
};

/** A known answer from a command declaration, or a lazy inference for owners without one. */
export type PayloadStdoutIntent = boolean | (() => Promise<boolean>);

export const failurePayloadStdout = async (
  rendererMode: "plain" | "json",
  intent: PayloadStdoutIntent | undefined,
): Promise<boolean> =>
  rendererMode === "json" && (typeof intent === "function" ? await intent() : intent === true);

export const rejectJsonControlConflicts = async (
  context: CliInvocationContext,
  payloadStdout: PayloadStdoutIntent | undefined,
): Promise<boolean> => {
  const error = jsonControlConflict();
  if (error === undefined) return false;
  setActiveCommandId("cli:json-control");
  const output = refusalOutputMode();
  await renderPreCommandFailure({
    context,
    commandId: "cli:json-control",
    error,
    ...output,
    payloadStdout: await failurePayloadStdout(output.rendererMode, payloadStdout),
    usage: true,
  });
  return true;
};

const applyRendererSelections = async (
  argv: ReadonlyArray<string>,
  context: CliInvocationContext,
  configGlobals: Awaited<ReturnType<typeof readConfigCliGlobals>>,
  protocolStdout: boolean,
): Promise<ReadonlyArray<string>> => {
  const trace = resolveTrace({
    argv,
    env: context.env,
    ...(configGlobals.tracing === undefined ? {} : { config: configGlobals.tracing }),
  });
  setActiveTrace(trace);
  const logLevelResolution = resolveLogLevel({
    argv: trace.remainingArgv,
    env: context.env,
    ...(configGlobals.logLevel === undefined ? {} : { configValue: configGlobals.logLevel }),
  });
  setActiveLogLevel(logLevelResolution.level);
  const resolution = await resolveCliRendererMode({
    argv: logLevelResolution.remainingArgv,
    env: context.env,
    loadConfigRenderer: async () => configGlobals.renderer,
  });
  const mode = protocolStdout
    ? resolution.mode
    : applyDebugRendererFlip({ verbose: logLevelResolution.verbose, renderer: resolution });
  setActiveRendererMode(mode);
  const color = resolveColorMode({
    argv: resolution.remainingArgv,
    env: context.env,
    configValue: configGlobals.color,
  });
  setActiveColorMode(color.mode);
  return color.remainingArgv;
};

const applyFormatSelections = (
  argv: ReadonlyArray<string>,
  context: CliInvocationContext,
  commandAbsent: boolean,
): void => {
  const deprecationWarnings = resolveCliDeprecationWarnings({ argv, env: context.env });
  setActiveDeprecationWarnings(deprecationWarnings.enabled);
  const extracted = extractFormatFlags(deprecationWarnings.remainingArgv);
  const formatResolution = selectResultFormat(extracted, { rendererMode: activeRendererMode() });
  setActiveResultFormat(formatResolution.format);
  // Bare --json lists command result keys; without a command, retain root text help.
  if (formatResolution.source === "json" && extracted.jsonList && commandAbsent) {
    setActiveResultFormat(DEFAULT_RESULT_FORMAT);
  }
  setActiveJsonControl(resolveJsonControl(extracted));
  setActiveJq(extracted.jq);
};

type SelectionError =
  | RendererSelectionError
  | LogLevelSelectionError
  | ColorSelectionError
  | NotImplementedError;

/** Keep the tagged error and fields; only the remediation gains the ownership guidance. */
const extendSelectionError = (error: SelectionError, hint: string): SelectionError => {
  if (error instanceof ColorSelectionError)
    return new ColorSelectionError({
      message: error.message,
      value: error.value,
      source: error.source,
      remediation: `${error.remediation} ${hint}`,
    });
  if (error instanceof RendererSelectionError)
    return new RendererSelectionError({
      message: error.message,
      value: error.value,
      source: error.source,
      remediation: `${error.remediation} ${hint}`,
    });
  if (error instanceof LogLevelSelectionError)
    return new LogLevelSelectionError({
      message: error.message,
      value: error.value,
      source: error.source,
      remediation: `${error.remediation} ${hint}`,
    });
  return new NotImplementedError({
    message: error.message,
    commandId: error.commandId,
    remediation: `${error.remediation} ${hint}`,
  });
};

export const applyInvocationSelections = async (
  globals: ReadonlyArray<string>,
  context: CliInvocationContext,
  configGlobals: Awaited<ReturnType<typeof readConfigCliGlobals>>,
  selection: {
    readonly protocolStdout: boolean;
    readonly commandAbsent: boolean;
    /** Present only for an enabled, non-wrapper tooling owner. */
    readonly ownership?: { readonly taskName: string };
    /** Parsed argv requests the owner's stdout payload grant, so machine failures move to stderr. */
    readonly payloadStdout?: PayloadStdoutIntent;
    /** Before routing, infer diagnostic output only if selection fails. */
    readonly diagnosticOutputArgv?: () => Promise<ReadonlyArray<string>>;
  },
): Promise<boolean> => {
  let rendererSelected = false;
  try {
    const remaining = await applyRendererSelections(
      globals,
      context,
      configGlobals,
      selection.protocolStdout,
    );
    rendererSelected = true;
    applyFormatSelections(remaining, context, selection.commandAbsent);
  } catch (error) {
    if (
      !(
        error instanceof RendererSelectionError ||
        (!rendererSelected &&
          (error instanceof LogLevelSelectionError ||
            error instanceof ColorSelectionError ||
            error instanceof NotImplementedError))
      )
    )
      throw error;
    let commandId = "cli:format-selection";
    if (error instanceof LogLevelSelectionError) commandId = "cli:log-level-selection";
    else if (error instanceof ColorSelectionError) commandId = "cli:color-selection";
    else if (!rendererSelected) commandId = "cli:renderer-selection";
    const match = failedLandoFlag(error);
    const rendered =
      selection.ownership !== undefined && match !== undefined
        ? extendSelectionError(error, selectionOwnershipHint(match, selection.ownership.taskName))
        : error;
    setActiveCommandId(commandId);
    const output = preCommandOutputMode({
      argv: (await selection.diagnosticOutputArgv?.()) ?? globals,
      env: context.env,
      configRenderer: configGlobals.renderer,
    });
    await renderPreCommandFailure({
      context,
      commandId,
      error: rendered,
      ...output,
      payloadStdout: await failurePayloadStdout(output.rendererMode, selection.payloadStdout),
      usage: true,
    });
    return true;
  }
  return false;
};

/** The last `--format` occurrence in Lando's tokens: the one selection acted on. */
export const lastFormatFlag = (globals: ReadonlyArray<string>): LandoFlagMatch | undefined => {
  let last: LandoFlagMatch | undefined;
  scanLandoFlags(globals, {
    "--format": (match) => {
      last = match;
    },
  });
  return last;
};
