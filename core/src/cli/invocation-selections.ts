import { COLOR_ENV_VAR, hostColorMode, isColorMode } from "@lando/renderer/color";
import * as RendererOutput from "@lando/renderer/output";
import { listSelectableResultKeys } from "@lando/sdk/command-result";
import {
  ColorSelectionError,
  JsonJqConflictError,
  JsonProjectionError,
  LogLevelSelectionError,
  NotImplementedError,
  RendererSelectionError,
} from "@lando/sdk/errors";
import { COLOR_MODES, type ColorMode, type LogLevel } from "@lando/sdk/schema";
import { Effect } from "effect";
import type { CliInvocationContext } from "../runtime/invocation-context";
import { selectionOwnershipHint } from "./cli-help";
import type { readConfigCliGlobals } from "./config-cli-globals";
import {
  DEFAULT_RESULT_FORMAT,
  type ExtractFormatFlagsResult,
  JSON_CONTROL_OFF,
  type JsonControl,
  type ResultFormat,
  type ResultFormatCapability,
  commandResultFormats,
  isEnvelopeResultFormat,
  isMachineResultFormat,
  isResultFormat,
  resolveJsonControl,
  scanFormatFlags,
  selectResultFormat,
  supportsResultFormat,
  unsupportedResultFormatError,
} from "./format-flags";
import {
  type LandoFlagMatch,
  failedLandoFlag,
  matchLandoFlag,
  scanLandoFlags,
  throwLandoFlagError,
} from "./lando-flags";
import { landoRenderer } from "./renderer/bundled-renderers";
import {
  DEFAULT_LOG_LEVEL,
  DEFAULT_RENDERER_MODE,
  type RendererMode,
  type TraceSelection,
  applyDebugRendererFlip,
  buildTraceSelection,
  deferredRendererFlagError,
  failureRendererSelection,
  missingLogLevelValueError,
  missingRendererValueError,
  selectLogLevel,
  selectRendererMode,
  validateLogLevelValue,
  validateRendererModeValue,
} from "./renderer-selection";
import { renderPreCommandFailure } from "./spec/command-boundary";

export type { TraceSelection } from "./renderer-selection";
export {
  DEFAULT_LOG_LEVEL,
  LOG_LEVEL_ENV_VAR,
  extractLogLevelFlags,
  isLogLevel,
  resolveLogLevel,
  resolveTrace,
} from "./renderer-selection";

/** Immutable output & diagnostic selections resolved once per CLI invocation. */
export interface CliOutputSelection {
  readonly rendererMode: RendererMode;
  readonly resultFormat: ResultFormat;
  readonly logLevel: LogLevel;
  readonly colorMode: ColorMode;
  readonly deprecationWarnings: boolean;
  readonly jsonControl: JsonControl;
  readonly projectResultKeys: ReadonlyArray<string> | undefined;
  readonly jqExpression: string | undefined;
  readonly trace: TraceSelection | undefined;
}

export const DEFAULT_CLI_OUTPUT_SELECTION: CliOutputSelection = Object.freeze({
  rendererMode: DEFAULT_RENDERER_MODE,
  resultFormat: DEFAULT_RESULT_FORMAT,
  logLevel: DEFAULT_LOG_LEVEL,
  colorMode: "auto",
  deprecationWarnings: true,
  jsonControl: JSON_CONTROL_OFF,
  projectResultKeys: undefined,
  jqExpression: undefined,
  trace: undefined,
});

export type FailureMode = {
  readonly rendererMode: "plain" | "json";
  readonly resultFormat: ResultFormat;
};

/** Invalid selections cannot mask the failure or override valid output intent. */
export const preCommandOutputMode = (input: {
  readonly argv: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly configRenderer?: string | undefined;
}): FailureMode => {
  const { argv, env, configRenderer } = input;
  const renderer = failureRendererSelection({ env, configValue: configRenderer });
  const flags = scanFormatFlags(argv, renderer.read);
  const resultFormat = selectResultFormat(flags, { rendererMode: renderer.resolve() }).format;
  return { rendererMode: isMachineResultFormat(resultFormat) ? "json" : "plain", resultFormat };
};

/** Applied-selection conflicts preserve their own refusal format, not lenient precedence. */
export const refusalOutputMode = (
  selections: Pick<CliOutputSelection, "rendererMode" | "resultFormat" | "jsonControl" | "jqExpression">,
): FailureMode => {
  if (selections.resultFormat === "ndjson") return { rendererMode: "json", resultFormat: "ndjson" };
  if (
    selections.rendererMode === "json" ||
    selections.jsonControl.mode !== "off" ||
    selections.jqExpression !== undefined
  )
    return { rendererMode: "json", resultFormat: "json" };
  return { rendererMode: "plain", resultFormat: "text" };
};

/** A known answer from a command declaration, or a lazy inference for owners without one. */
export type PayloadStdoutIntent = boolean | (() => Promise<boolean>);

export const failurePayloadStdout = async (
  rendererMode: "plain" | "json",
  intent: PayloadStdoutIntent | undefined,
): Promise<boolean> =>
  rendererMode === "json" && (typeof intent === "function" ? await intent() : intent === true);

export const emitJsonListModeIfRequested = async (
  selections: Pick<CliOutputSelection, "jsonControl" | "rendererMode">,
  resultSchema: unknown,
  context?: CliInvocationContext,
): Promise<boolean> => {
  switch (selections.jsonControl.mode) {
    case "list":
      await Effect.runPromise(
        RendererOutput.writeResultLine(JSON.stringify(listSelectableResultKeys(resultSchema))).pipe(
          Effect.provide(
            RendererOutput.layerServiceForMode(selections.rendererMode, landoRenderer, context?.io),
          ),
        ),
      );
      return true;
    case "off":
    case "keys":
      return false;
    default:
      return selections.jsonControl satisfies never;
  }
};

const jsonControlConflict = (
  selections: Pick<CliOutputSelection, "resultFormat" | "jsonControl" | "jqExpression">,
): JsonJqConflictError | JsonProjectionError | undefined => {
  const control = selections.jsonControl;
  if (control.mode === "list" && selections.jqExpression !== undefined) {
    return new JsonJqConflictError({
      message: "Cannot combine --jq with bare --json.",
      remediation: "cannot use --jq with bare --json; pass --json key1,key2 or omit --json",
    });
  }
  if (
    (control.mode === "keys" || selections.jqExpression !== undefined) &&
    !isEnvelopeResultFormat(selections.resultFormat)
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

export const rejectJsonControlConflicts = async (
  selections: CliOutputSelection,
  context: CliInvocationContext,
  payloadStdout: PayloadStdoutIntent | undefined,
): Promise<boolean> => {
  const error = jsonControlConflict(selections);
  if (error === undefined) return false;
  const output = refusalOutputMode(selections);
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

/**
 * Refuses a `--format` value the resolved command does not implement, naming
 * the formats it does. Must run before any surface that can succeed for the
 * requested command — notably `--json` key listing — or an unsupported format
 * still exits 0. Returns true when the run was refused and the caller must stop.
 */
export const rejectUnsupportedResultFormat = async (
  commandId: string,
  command: ResultFormatCapability | undefined,
  selections: Pick<CliOutputSelection, "rendererMode" | "resultFormat" | "jsonControl" | "jqExpression">,
  options: {
    readonly payloadStdout?: boolean;
    readonly context?: CliInvocationContext;
    /** Ownership guidance appended after the allowed-value remediation. */
    readonly remediationSuffix?: string;
  } = {},
): Promise<boolean> => {
  if (supportsResultFormat(command, selections.resultFormat)) return false;
  const refusal = unsupportedResultFormatError({
    commandId,
    value: selections.resultFormat,
    supported: commandResultFormats(command),
  });
  await renderPreCommandFailure({
    ...(options.context === undefined ? {} : { context: options.context }),
    commandId,
    error:
      options.remediationSuffix === undefined
        ? refusal
        : new RendererSelectionError({
            message: refusal.message,
            value: refusal.value,
            source: refusal.source,
            remediation: `${refusal.remediation} ${options.remediationSuffix}`,
          }),
    ...refusalOutputMode(selections),
    ...(options.payloadStdout === true ? { payloadStdout: true } : {}),
    usage: true,
  });
  return true;
};

const COLOR_ALLOWED_DISPLAY = COLOR_MODES.join(", ");
const COLOR_REMEDIATION = `Use --color=<value> or ${COLOR_ENV_VAR}=<value> where <value> is one of: ${COLOR_ALLOWED_DISPLAY}.`;

const validateColorValue = (value: string, source: "flag" | "env"): ColorMode => {
  if (isColorMode(value)) return value;
  throw new ColorSelectionError({
    message: `Unsupported color value "${value}" from ${source}. Allowed: ${COLOR_ALLOWED_DISPLAY}.`,
    value,
    source,
    remediation: COLOR_REMEDIATION,
  });
};

const readJsonFieldList = (raw: string): readonly string[] | undefined => {
  const fields = raw.split(",").map((segment) => segment.trim());
  return fields.some((field) => field === "") ? undefined : fields;
};

const FORMAT_REMEDIATION =
  "Use --format=<value> where <value> is one of: text, json, yaml, table, ndjson. Use --json or -j as a shortcut for --format=json.";

const resolveFormatMatches = (matches: ReadonlyArray<LandoFlagMatch>): ExtractFormatFlagsResult => {
  let format: ResultFormat | undefined;
  let json = false;
  let jsonList = false;
  let jsonFields: readonly string[] | undefined;
  let jq: string | undefined;
  for (const match of matches) {
    switch (match.flag.spelling) {
      case "-j":
        json = true;
        break;
      case "--json": {
        const value = match.value;
        const fields = value === undefined ? undefined : readJsonFieldList(value);
        if (value !== undefined && fields === undefined) {
          throwLandoFlagError(
            new RendererSelectionError({
              message: `Invalid --json field list "${value}".`,
              value,
              source: "flag",
              remediation: FORMAT_REMEDIATION,
            }),
            match,
          );
        }
        json = true;
        jsonList = value === undefined;
        jsonFields = fields;
        break;
      }
      case "--jq": {
        const value = match.value;
        if (value === undefined || (match.attached && value === "")) {
          return throwLandoFlagError(
            new RendererSelectionError({
              message: "--jq requires a value.",
              value: "",
              source: "flag",
              remediation: FORMAT_REMEDIATION,
            }),
            match,
          );
        }
        jq = value;
        json = true;
        break;
      }
      case "--format": {
        const value = match.value;
        if (value === undefined || (match.attached && value === "")) {
          return throwLandoFlagError(
            new RendererSelectionError({
              message: "--format requires a value (one of: text, json, yaml, table, ndjson).",
              value: "",
              source: "flag",
              remediation: FORMAT_REMEDIATION,
            }),
            match,
          );
        }
        if (!isResultFormat(value)) {
          return throwLandoFlagError(
            new RendererSelectionError({
              message: `Unsupported result format value "${value}" from flag. Allowed: text, json, yaml, table, ndjson.`,
              value,
              source: "flag",
              remediation: FORMAT_REMEDIATION,
            }),
            match,
          );
        }
        format = value;
        break;
      }
    }
  }
  return {
    json,
    jsonList,
    remainingArgv: [],
    ...(format === undefined ? {} : { format }),
    ...(jsonFields === undefined ? {} : { jsonFields }),
    ...(jq === undefined ? {} : { jq }),
  };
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

/**
 * Resolve all Lando selection flags (trace, log-level, renderer, color, deprecation warnings,
 * format/json/jq) in ONE pass over `globals`. Returns the immutable `CliOutputSelection` or
 * `"handled"` when an invalid selection rendered its pre-command failure.
 */
export const resolveInvocationSelections = async (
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
): Promise<CliOutputSelection | "handled"> => {
  let traceFlag = false;
  let debugFlag = false;
  let verboseFlag = false;
  let deprecationDisabledFlag = false;
  let deferredMatch: LandoFlagMatch | undefined;
  const logLevelMatches: LandoFlagMatch[] = [];
  const rendererMatches: LandoFlagMatch[] = [];
  const colorMatches: LandoFlagMatch[] = [];
  const formatMatches: LandoFlagMatch[] = [];

  // Single O(n) pass over `globals` collecting raw matches by category.
  for (let index = 0; index < globals.length; index += 1) {
    const token = globals[index];
    if (token === undefined) continue;
    if (token === "--") break;
    const match = matchLandoFlag(token, globals[index + 1]);
    if (match === undefined) continue;
    index += match.consumed;
    if (match.flag.role === "reserved") {
      deferredMatch ??= match;
      continue;
    }
    switch (match.flag.spelling) {
      case "--trace":
        traceFlag = true;
        break;
      case "--debug":
        debugFlag = true;
        break;
      case "--verbose":
        verboseFlag = true;
        break;
      case "--log-level":
        logLevelMatches.push(match);
        break;
      case "--renderer":
        rendererMatches.push(match);
        break;
      case "--color":
        colorMatches.push(match);
        break;
      case "--no-deprecation-warnings":
        deprecationDisabledFlag = true;
        break;
      case "--format":
      case "--json":
      case "-j":
      case "--jq":
        formatMatches.push(match);
        break;
    }
  }

  let rendererSelected = false;
  try {
    // 1. Trace
    const trace = buildTraceSelection(traceFlag, {
      env: context.env,
      ...(configGlobals.tracing === undefined ? {} : { config: configGlobals.tracing }),
    });

    // 2. Log level
    let flagLogLevel: LogLevel | undefined;
    for (const match of logLevelMatches) {
      const value = match.value;
      if (value === undefined || (match.attached && value === ""))
        return throwLandoFlagError(missingLogLevelValueError(), match);
      try {
        flagLogLevel = validateLogLevelValue(value, "flag");
      } catch (error) {
        return throwLandoFlagError(error, match);
      }
    }
    const logLevelResolution = selectLogLevel(
      {
        debug: debugFlag,
        verbose: verboseFlag,
        remainingArgv: [],
        ...(flagLogLevel === undefined ? {} : { level: flagLogLevel }),
      },
      {
        env: context.env,
        ...(configGlobals.logLevel === undefined ? {} : { configValue: configGlobals.logLevel }),
      },
    );

    // 3. Renderer (deferred flags first, then --renderer, env, config)
    if (deferredMatch !== undefined) {
      return throwLandoFlagError(deferredRendererFlagError(deferredMatch.flag.spelling), deferredMatch);
    }
    let flagRenderer: RendererMode | undefined;
    for (const match of rendererMatches) {
      const value = match.value;
      if (value === undefined || (match.attached && value === ""))
        return throwLandoFlagError(missingRendererValueError(), match);
      try {
        flagRenderer = validateRendererModeValue(value, "flag");
      } catch (error) {
        return throwLandoFlagError(error, match);
      }
    }
    const rendererResolution = selectRendererMode(
      { ...(flagRenderer === undefined ? {} : { mode: flagRenderer }), remainingArgv: [] },
      {
        env: context.env,
        ...(configGlobals.renderer === undefined ? {} : { configValue: configGlobals.renderer }),
      },
    );
    const rendererMode = selection.protocolStdout
      ? rendererResolution.mode
      : applyDebugRendererFlip({ verbose: logLevelResolution.verbose, renderer: rendererResolution });

    // 4. Color
    let flagColor: ColorMode | undefined;
    for (const match of colorMatches) {
      const value = match.value;
      if (value === undefined || (match.attached && value === "")) {
        return throwLandoFlagError(
          new ColorSelectionError({
            message: `--color requires a value (one of: ${COLOR_ALLOWED_DISPLAY}).`,
            value: "",
            source: "flag",
            remediation: COLOR_REMEDIATION,
          }),
          match,
        );
      }
      try {
        flagColor = validateColorValue(value, "flag");
      } catch (error) {
        return throwLandoFlagError(error, match);
      }
    }
    const envColor = context.env[COLOR_ENV_VAR];
    const configColor = isColorMode(configGlobals.color) ? configGlobals.color : undefined;
    const selectedColor =
      flagColor ??
      (envColor === undefined || envColor === "" ? configColor : validateColorValue(envColor, "env"));
    const colorMode =
      selectedColor === undefined || selectedColor === "auto" ? hostColorMode(context.env) : selectedColor;

    rendererSelected = true;

    // 5. Deprecation warnings
    const deprecationWarnings = !deprecationDisabledFlag && context.env.LANDO_DEPRECATION_WARNINGS !== "0";

    // 6. Format / JSON control / jq
    const extractedFormat = resolveFormatMatches(formatMatches);
    const formatResolution = selectResultFormat(extractedFormat, { rendererMode });
    const resultFormat =
      formatResolution.source === "json" && extractedFormat.jsonList && selection.commandAbsent
        ? DEFAULT_RESULT_FORMAT
        : formatResolution.format;
    const jsonControl = resolveJsonControl(extractedFormat);

    return Object.freeze({
      rendererMode,
      resultFormat,
      logLevel: logLevelResolution.level,
      colorMode,
      deprecationWarnings,
      jsonControl,
      projectResultKeys: jsonControl.mode === "keys" ? jsonControl.keys : undefined,
      jqExpression: extractedFormat.jq,
      trace,
    });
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
    return "handled";
  }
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
