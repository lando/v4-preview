import { RendererSelectionError } from "@lando/sdk/errors";
import { type LandoFlagMatch, scanLandoFlags, throwLandoFlagError } from "./lando-flags";
import type { RendererMode } from "./renderer-selection";
import {
  DEFAULT_RESULT_FORMAT,
  JSON_CONTROL_OFF,
  type JsonControl,
  RESULT_FORMATS,
  type ResultFormat,
  isResultFormat,
} from "./spec/format-capabilities";

export {
  DEFAULT_RESULT_FORMAT,
  JSON_CONTROL_OFF,
  type JsonControl,
  OPT_IN_RESULT_FORMATS,
  type OptInResultFormat,
  RESULT_FORMATS,
  type ResultFormat,
  type ResultFormatCapability,
  UNIVERSAL_RESULT_FORMATS,
  advertisedOptInFormats,
  commandResultFormats,
  emitsFrames,
  isEnvelopeResultFormat,
  isMachineResultFormat,
  isResultFormat,
  supportsResultFormat,
} from "./spec/format-capabilities";

const ALLOWED_VALUES_DISPLAY = RESULT_FORMATS.join(", ");
const REMEDIATION = `Use --format=<value> where <value> is one of: ${ALLOWED_VALUES_DISPLAY}. Use --json or -j as a shortcut for --format=json.`;

const invalidFormatError = (value: string): RendererSelectionError =>
  new RendererSelectionError({
    message: `Unsupported result format value "${value}" from flag. Allowed: ${ALLOWED_VALUES_DISPLAY}.`,
    value,
    source: "flag",
    remediation: REMEDIATION,
  });

const missingFormatValueError = (): RendererSelectionError =>
  new RendererSelectionError({
    message: `--format requires a value (one of: ${ALLOWED_VALUES_DISPLAY}).`,
    value: "",
    source: "flag",
    remediation: REMEDIATION,
  });

const missingJqValueError = (): RendererSelectionError =>
  new RendererSelectionError({
    message: "--jq requires a value.",
    value: "",
    source: "flag",
    remediation: REMEDIATION,
  });

const readJsonFieldList = (raw: string): readonly string[] | undefined => {
  const fields = raw.split(",").map((segment) => segment.trim());
  return fields.some((field) => field === "") ? undefined : fields;
};

const invalidJsonFieldListError = (raw: string): RendererSelectionError =>
  new RendererSelectionError({
    message: `Invalid --json field list "${raw}".`,
    value: raw,
    source: "flag",
    remediation: REMEDIATION,
  });

export interface ExtractFormatFlagsResult {
  readonly format?: ResultFormat;
  readonly json: boolean;
  readonly jsonFields?: readonly string[];
  readonly jsonList: boolean;
  readonly jq?: string;
  readonly remainingArgv: ReadonlyArray<string>;
}

/** Keep the valid selections and the first rejected occurrence, without throwing. */
export const scanFormatFlags = (
  argv: ReadonlyArray<string>,
  onRenderer?: (match: LandoFlagMatch) => void,
): ExtractFormatFlagsResult & {
  readonly invalid:
    | { readonly match: LandoFlagMatch; readonly error: () => RendererSelectionError }
    | undefined;
} => {
  let invalid: { readonly match: LandoFlagMatch; readonly error: () => RendererSelectionError } | undefined;
  const reject = (match: LandoFlagMatch, error: () => RendererSelectionError): void => {
    invalid ??= { match, error };
  };
  let format: ResultFormat | undefined;
  let json = false;
  let jsonList = false;
  let jsonFields: readonly string[] | undefined;
  let jq: string | undefined;
  const remaining = scanLandoFlags(argv, {
    ...(onRenderer === undefined ? {} : { "--renderer": onRenderer }),
    "-j": () => {
      json = true;
    },
    "--json": (match) => {
      const value = match.value;
      const fields = value === undefined ? undefined : readJsonFieldList(value);
      if (value !== undefined && fields === undefined)
        return reject(match, () => invalidJsonFieldListError(value));
      json = true;
      jsonList = value === undefined;
      jsonFields = fields;
    },
    "--jq": (match) => {
      const value = match.value;
      if (value === undefined || (match.attached && value === "")) return reject(match, missingJqValueError);
      jq = value;
      json = true;
    },
    "--format": (match) => {
      const value = match.value;
      if (value === undefined || (match.attached && value === ""))
        return reject(match, missingFormatValueError);
      if (!isResultFormat(value)) return reject(match, () => invalidFormatError(value));
      format = value;
    },
  });

  return {
    json,
    jsonList,
    remainingArgv: remaining,
    invalid,
    ...(format === undefined ? {} : { format }),
    ...(jsonFields === undefined ? {} : { jsonFields }),
    ...(jq === undefined ? {} : { jq }),
  };
};

export const extractFormatFlags = (argv: ReadonlyArray<string>): ExtractFormatFlagsResult => {
  const { invalid, ...flags } = scanFormatFlags(argv);
  if (invalid !== undefined) throwLandoFlagError(invalid.error(), invalid.match);
  return flags;
};

export const resolveJsonControl = (extractResult: ExtractFormatFlagsResult): JsonControl => {
  if (extractResult.jsonFields !== undefined) {
    return { mode: "keys", keys: extractResult.jsonFields };
  }
  if (extractResult.jsonList) {
    return { mode: "list" };
  }
  return JSON_CONTROL_OFF;
};

export interface ResolveResultFormatOptions {
  readonly argv?: ReadonlyArray<string>;
  readonly rendererMode?: RendererMode;
  readonly defaultFormat?: ResultFormat;
}

export interface ResolveResultFormatResult {
  readonly format: ResultFormat;
  readonly remainingArgv: ReadonlyArray<string>;
  readonly source: "format" | "json" | "renderer" | "default";
}

export const selectResultFormat = (
  flagResult: ExtractFormatFlagsResult,
  options: Omit<ResolveResultFormatOptions, "argv">,
): ResolveResultFormatResult => {
  if (flagResult.format !== undefined) {
    return { format: flagResult.format, remainingArgv: flagResult.remainingArgv, source: "format" };
  }
  if (flagResult.json) {
    return { format: "json", remainingArgv: flagResult.remainingArgv, source: "json" };
  }
  if (options.rendererMode === "json") {
    return { format: "json", remainingArgv: flagResult.remainingArgv, source: "renderer" };
  }
  return {
    format: options.defaultFormat ?? DEFAULT_RESULT_FORMAT,
    remainingArgv: flagResult.remainingArgv,
    source: "default",
  };
};

export const resolveResultFormat = (options: ResolveResultFormatOptions = {}): ResolveResultFormatResult =>
  selectResultFormat(extractFormatFlags(options.argv ?? []), options);

export const unsupportedResultFormatError = (input: {
  readonly commandId: string;
  readonly value: ResultFormat;
  readonly supported: ReadonlyArray<ResultFormat>;
}): RendererSelectionError => {
  const allowed = input.supported.join(", ");
  return new RendererSelectionError({
    message: `${input.commandId} does not support result format "${input.value}". Allowed: ${allowed}.`,
    value: input.value,
    source: "flag",
    remediation: `Use --format=<value> where <value> is one of: ${allowed}.`,
  });
};
